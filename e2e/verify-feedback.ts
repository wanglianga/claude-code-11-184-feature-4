/**
 * 选角反馈流程端到端验证。
 *
 * 关键约束：评委（预览/批准/撤回/替换/重发）与候选人（本人查看）跑在**两个相互独立的
 * Chromium 实例**里（各自独立浏览器进程、独立 cookie 仓），第三个独立上下文扮演同名另一位演员。
 *
 * 覆盖：
 * 1. 组内预览（合规片段可播、受控片段无任何可触发元素）；
 * 2. 批准前本人不可见、直接取媒体 403、站内链接 403 且零 /media 请求；
 * 3. 批准后 1 秒内本人首次拿到文字（数据面计时 + UI 渲染计时分别记录）；
 * 4. 本人仅可读本人批准部分：受控片段零下发、同名演员互相 403；
 * 5. 单段撤回：下一次访问媒体 410 不可取得，文字与合法链接保留、链接仍可打开；
 * 6. 不合规内容全程零请求（网络日志按片段 id 审计）；
 * 7. 单段替换 vs 整份重发：分别记录内容范围（携带/丢弃段、条数）与等待（API/UI 毫秒、字节）。
 */
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const ROOT = path.resolve(import.meta.dirname, '..');
const REPORT_DIR = path.join(ROOT, 'e2e', 'report');
const INTERNAL_RE = /^\/play\/[A-Za-z0-9_-]+\?t=\d+(\.\d+)?$/;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Assertion { name: string; ok: boolean; detail: string }
const assertions: Assertion[] = [];
const assert = (name: string, ok: boolean, detail: string) => {
  assertions.push({ name, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${name}: ${detail}`);
};

interface NetRec { phase: string; url: string; status: number; bytes: number; kind: string; ts: number }
interface Timing {
  operation: string;
  apiMs: number | null;
  uiMs: number | null;
  scope: Record<string, unknown>;
  bytes: number | null;
}
const timings: Timing[] = [];

class NetLog {
  recs: NetRec[] = [];
  phase = 'boot';
  /** 测试脚本主动发起的负向安全探针（不计入"应用零请求"审计，但须全部 4xx 且 0 字节） */
  probes = new Set<string>();
  markProbe(url: string) { this.probes.add(url); }
  attach(ctx: BrowserContext) {
    ctx.on('response', async (res) => {
      const url = res.url();
      if (!url.includes('/api/') && !url.includes('/media/')) return;
      let bytes = 0;
      try {
        bytes = Number(res.headers()['content-length'] ?? 0) || 0;
      } catch { /* ignore */ }
      const kind = url.includes('/media/')
        ? 'media'
        : url.includes('/clips/') && url.endsWith('/media')
          ? 'clip-media'
          : 'api';
      this.recs.push({
        phase: this.phase,
        url,
        status: res.status(),
        bytes,
        kind,
        ts: Date.now(),
      });
    });
  }
  phaseBytes(phase: string, kinds?: string[]) {
    return this.recs
      .filter((r) => r.phase === phase && (!kinds || kinds.includes(r.kind)))
      .reduce((a, r) => a + r.bytes, 0);
  }
  phaseReqs(phase: string) {
    return this.recs.filter((r) => r.phase === phase);
  }
  urlsContaining(sub: string) {
    return this.recs.filter((r) => r.url.includes(sub)).map((r) => r.url);
  }
  /** 应用自身（非测试探针）针对某 id 发出的请求 */
  appHits(ids: string[]) {
    return this.recs.filter(
      (r) => !this.probes.has(r.url) && ids.some((id) => r.url.includes(id)),
    );
  }
}

async function login(browser: Browser, username: string, password: string, net: NetLog) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  net.attach(ctx);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('[data-testid="login-username"]', username);
  await page.fill('[data-testid="login-password"]', password);
  await page.click('[data-testid="login-submit"]');
  await page.waitForSelector('[data-testid="whoami"]', { timeout: 30000 });
  return { ctx, page };
}

async function apiJson(page: Page, path: string, init?: RequestInit) {
  return page.evaluate(
    async ({ path, init }) => {
      const r = await fetch(path, { credentials: 'same-origin', ...init });
      let body: any = null;
      try { body = await r.json(); } catch { /* no body */ }
      return { status: r.status, body };
    },
    { path, init: init as RequestInit | undefined },
  );
}

/** 只取 1 字节探测媒体可达性与总大小（Range 0-0 → 206），避免下载整段。 */
async function mediaProbe(page: Page, url: string) {
  return page.evaluate(async (u) => {
    const r = await fetch(u, { credentials: 'same-origin', headers: { Range: 'bytes=0-0' } });
    const total = Number((r.headers.get('content-range') ?? '').split('/')[1] ?? 0);
    try { await r.body?.cancel(); } catch { /* ignore */ }
    return { status: r.status, totalBytes: total };
  }, url);
}

async function main() {
  fs.mkdirSync(REPORT_DIR, { recursive: true });

  // 两个相互独立的 Chromium 实例（独立进程与用户目录）
  const judgeBrowser = await chromium.launch({ headless: true });
  const actorBrowser = await chromium.launch({ headless: true });
  const judgeNet = new NetLog();
  const actorNet = new NetLog();

  const judge = await login(judgeBrowser, 'judge1', 'judge1', judgeNet);
  const judgePage = judge.page;

  // ---------- 阶段 0：重置演示基线并核对样本结构 ----------
  judgeNet.phase = 'reset';
  await apiJson(judgePage, '/api/feedback/admin/reset-demo', { method: 'POST' });
  const { body: listBody } = await apiJson(judgePage, '/api/feedback/packets');
  const packets = listBody.packets as any[];
  const pktA3 = packets.find((p) => p.id === 'pkt-a3-1')!;
  const pktA4 = packets.find((p) => p.id === 'pkt-a4-1')!;
  assert('两份草稿基线', pktA3?.status === 'draft' && pktA4?.status === 'draft',
    `pkt-a3-1=${pktA3?.status} pkt-a4-1=${pktA4?.status}`);

  const sameNameActors = new Set(packets.map((p) => p.actor.displayName));
  assert('两名同名演员', sameNameActors.size === 1 && sameNameActors.has('林知秋'),
    `演员显示名集合=[${[...sameNameActors].join('、')}]，账号分别为 ${pktA3.actor.username}/${pktA4.actor.username}`);
  const titlesA3 = new Set(pktA3.clips.map((c: any) => c.title));
  const titlesA4 = new Set(pktA4.clips.map((c: any) => c.title));
  assert('每人两个同名片段',
    pktA3.clips.length === 2 && pktA4.clips.length === 2 &&
    titlesA3.size === 1 && titlesA4.size === 1 && titlesA3.has('动作片段'),
    `两包各 2 段且同名「${[...titlesA3][0]}」`);

  const cA3Good = pktA3.clips.find((c: any) => c.compliant)!;
  const cA3Bad = pktA3.clips.find((c: any) => !c.compliant)!;
  const cA4Good = pktA4.clips.find((c: any) => c.compliant)!;
  const cA4Bad = pktA4.clips.find((c: any) => !c.compliant)!;
  assert('合规片段持合法站内时点链接',
    !!cA3Good.mediaUrl && INTERNAL_RE.test(cA3Good.linkUrl) && cA3Good.linkTimeSec === 250.5,
    `${cA3Good.id} link=${cA3Good.linkUrl}`);
  assert('受控片段无媒体无链接',
    cA3Bad.status === 'controlled' && cA3Bad.mediaUrl === null && cA3Bad.linkUrl === null &&
    cA4Bad.mediaUrl === null && cA4Bad.linkUrl === null,
    `受控段 ${cA3Bad.id}/${cA4Bad.id} 均无 mediaUrl/linkUrl`);

  // ---------- 阶段 1：选角组组内预览（独立 Chromium #1） ----------
  judgeNet.phase = 'preview';
  await judgePage.goto(`${BASE}/feedback`, { waitUntil: 'domcontentloaded' });
  await judgePage.waitForSelector('[data-testid="feedback-admin"]', { timeout: 30000 });
  const adminControlled = await judgePage.$(`[data-clip-id="${cA3Bad.id}"]`);
  const controlledTriggerCount = await adminControlled!.evaluate(
    (el) => el.querySelectorAll('a,button,video,audio,iframe,img').length,
  );
  assert('受控片段无任何可触发元素', controlledTriggerCount === 0,
    `受控段 DOM 内可触发元素数=${controlledTriggerCount}（仅有文字留档）`);
  const previewVideo = judgePage.locator(`[data-testid="clip-video-${cA3Good.id}"]`);
  await previewVideo.waitFor({ timeout: 15000 });
  const previewMs = await judgePage.evaluate((id) => {
    const v = document.querySelector(`[data-testid="clip-video-${id}"]`) as HTMLVideoElement;
    const t0 = performance.now();
    return Promise.race([
      new Promise<number>((resolve) => {
        v.addEventListener('loadeddata', () => resolve(performance.now() - t0), { once: true });
        void v.play();
      }),
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 8000)),
    ]);
  }, cA3Good.id);
  assert('组内预览可播放且首帧 ≤3s', previewMs >= 0 && previewMs <= 3000,
    `合规片段 loadeddata 耗时 ${Math.round(previewMs)}ms`);
  await judgePage.evaluate((id) => {
    (document.querySelector(`[data-testid="clip-video-${id}"]`) as HTMLVideoElement).pause();
  }, cA3Good.id);

  // ---------- 演员浏览器（独立 Chromium #2）：批准前什么都拿不到 ----------
  const actor3 = await login(actorBrowser, 'actor3', 'actor3', actorNet);
  const a3 = actor3.page;
  actorNet.phase = 'before-approve';
  await a3.goto(`${BASE}/my-feedback`, { waitUntil: 'domcontentloaded' });
  await a3.waitForSelector('[data-testid="feedback-mine"]', { timeout: 30000 });
  const emptyVisible = await a3.isVisible('[data-testid="feedback-empty"]');
  assert('批准前本人无反馈', emptyVisible, '演员页显示「暂无获准反馈」');
  const beforeMedia = await apiJson(a3, `/api/feedback/clips/${cA3Good.id}/media`);
  actorNet.markProbe(`${BASE}/api/feedback/clips/${cA3Good.id}/media`);
  assert('草稿片段媒体直接取被拒(403)', beforeMedia.status === 403,
    `GET 受控媒体出口 → ${beforeMedia.status}`);
  const controlledProbe = await apiJson(a3, `/api/feedback/clips/${cA3Bad.id}/media`);
  actorNet.markProbe(`${BASE}/api/feedback/clips/${cA3Bad.id}/media`);
  assert('受控片段媒体不存在(404)', controlledProbe.status === 404,
    `GET 受控不合规段媒体 → ${controlledProbe.status}（安全探针，非应用请求）`);
  await a3.goto(`${BASE}${cA3Good.linkUrl}`, { waitUntil: 'domcontentloaded' });
  const deniedVisible = await a3.waitForSelector('[data-testid="play-denied"]', { timeout: 15000 });
  assert('未批准时站内链接拒放', !!deniedVisible, 'play-info 返回 403，页面显示拒放说明');
  const mediaBeforeApprove = actorNet.phaseReqs('before-approve').filter((r) => r.kind === 'media');
  assert('拒放时零 /media 请求', mediaBeforeApprove.length === 0,
    `该阶段 /media 请求数=${mediaBeforeApprove.length}`);

  // ---------- 阶段 2：评委确认批准；演员侧 1 秒内首次出现文字 ----------
  judgeNet.phase = 'approve';
  const tApprove = Date.now();
  await judgePage.click(`[data-testid="approve-pkt-a3-1"]`);
  await judgePage.waitForSelector(`[data-packet-id="pkt-a3-1"][data-packet-status="approved"]`,
    { timeout: 15000 });
  // 数据面：轮询本人接口，测量批准后多久首次拿到文字
  const firstText = await a3.waitForFunction(
    async () => {
      const r = await fetch('/api/feedback/my');
      const j = await r.json();
      return j.packet ? j.packet.note : null;
    },
    null,
    { timeout: 8000, polling: 50 },
  );
  const approveApiMs = Date.now() - tApprove;
  assert('批准后 1 秒内首次文字出现（数据面）', approveApiMs <= 1000,
    `批准点击 → 本人接口首次返回文字 ${approveApiMs}ms`);
  // UI 面：整页加载到文字渲染
  const tUi = Date.now();
  await a3.goto(`${BASE}/my-feedback`, { waitUntil: 'domcontentloaded' });
  await a3.waitForSelector('[data-testid="feedback-note"]', { timeout: 15000 });
  const approveUiMs = Date.now() - tUi;
  const noteText = (await firstText.jsonValue()) as string;
  timings.push({
    operation: '确认批准 pkt-a3-1',
    apiMs: approveApiMs,
    uiMs: approveUiMs,
    scope: { packetClips: 2, actorVisibleClips: 1, droppedControlled: 1 },
    bytes: null,
  });

  // ---------- 阶段 3：本人查看批准部分 + 打开/复制入口 ----------
  actorNet.phase = 'actor-view';
  const myBody = await apiJson(a3, '/api/feedback/my');
  const myPacket = myBody.body.packet;
  assert('本人仅见获准部分（受控段零下发）',
    myPacket.clips.length === 1 &&
    myPacket.clips[0].id === cA3Good.id &&
    JSON.stringify(myPacket).includes(cA3Bad.id) === false,
    `本人接口片段=[${myPacket.clips.map((c: any) => c.id).join(',')}]，响应中无受控段 id`);
  assert('文字说明保留且内容一致',
    ((await a3.textContent('[data-testid="feedback-note"]')) ?? '').includes(noteText.slice(0, 20)),
    '本人页渲染的说明与反馈包 note 一致');
  const myVideo = a3.locator(`[data-testid="my-clip-video-${cA3Good.id}"]`);
  await myVideo.waitFor({ timeout: 15000 });
  // 打开站内时点链接：授权后才拿到 hlsUrl 并产生 /media 请求
  await a3.click(`[data-testid="my-open-${cA3Good.id}"]`);
  await a3.waitForSelector('[data-testid="play-granted"]', { timeout: 15000 });
  await a3.waitForFunction(
    () => {
      const v = document.querySelector('video');
      return v && v.readyState >= 2;
    },
    null,
    { timeout: 30000 },
  );
  const hlsReq = actorNet.phaseReqs('actor-view').find((r) => r.url.includes('/media/hls/'));
  assert('合法链接可打开并取流',
    !!hlsReq && hlsReq.status === 200 && hlsReq.url.includes(cA3Good.sourceSubmissionId),
    `授权后 HLS 请求 ${hlsReq?.url ?? '未发生'} → ${hlsReq?.status ?? '—'}`);
  await a3.goto(`${BASE}/my-feedback`, { waitUntil: 'domcontentloaded' });
  await a3.waitForSelector('[data-testid="feedback-note"]');
  await a3.click(`[data-testid="my-copy-${cA3Good.id}"]`);
  await a3.waitForSelector('[data-testid="my-copy-toast"]', { timeout: 10000 });
  const clipboard = await a3.evaluate(() => navigator.clipboard.readText());
  assert('复制入口产出完整站内时点链接',
    clipboard === `${BASE}${cA3Good.linkUrl}` && INTERNAL_RE.test(new URL(clipboard).pathname + new URL(clipboard).search),
    `剪贴板=${clipboard}`);

  // ---------- 阶段 4：单段撤回——下次访问不可取得，文字与合法链接仍可用 ----------
  judgeNet.phase = 'withdraw';
  const tW = Date.now();
  await judgePage.goto(`${BASE}/feedback`, { waitUntil: 'domcontentloaded' });
  await judgePage.click(`[data-testid="withdraw-${cA3Good.id}"]`);
  await judgePage.waitForSelector(`[data-clip-id="${cA3Good.id}"][data-clip-status="withdrawn"]`,
    { timeout: 15000 });
  const withdrawMs = Date.now() - tW;

  actorNet.phase = 'after-withdraw';
  await a3.goto(`${BASE}/my-feedback`, { waitUntil: 'domcontentloaded' });
  await a3.waitForSelector(`[data-testid="my-withdrawn-${cA3Good.id}"]`, { timeout: 15000 });
  const videoGone = await a3.$(`[data-testid="my-clip-video-${cA3Good.id}"]`);
  const noteKept = await a3.isVisible(`[data-testid="my-clip-note-${cA3Good.id}"]`);
  const linkKept = await a3.isVisible(`[data-testid="my-open-${cA3Good.id}"]`);
  assert('撤回后片段不可取得且无媒体元素', videoGone === null, '本人页已无该片段 <video>');
  assert('撤回后文字说明保留', noteKept, '片段说明文字仍在');
  assert('撤回后合法链接保留', linkKept, '站内时点链接按钮仍在');
  // 再次直接取流：410
  const withdrawnProbe = await apiJson(a3, `/api/feedback/clips/${cA3Good.id}/media`);
  actorNet.markProbe(`${BASE}/api/feedback/clips/${cA3Good.id}/media`);
  assert('撤回媒体再访问返回 410', withdrawnProbe.status === 410,
    `第二次访问媒体出口 → ${withdrawnProbe.status}`);
  // 链接仍可打开
  await a3.click(`[data-testid="my-open-${cA3Good.id}"]`);
  await a3.waitForSelector('[data-testid="play-granted"]', { timeout: 15000 });
  const linkStillWorks = actorNet.phaseReqs('after-withdraw').some((r) => r.url.includes('/media/hls/') && r.status === 200);
  assert('撤回后合法链接仍可取流', linkStillWorks, 'play-info 继续授权，HLS 200');
  timings.push({
    operation: '单段撤回 fc-a3-1',
    apiMs: withdrawMs,
    uiMs: null,
    scope: { before: 'approved 1 段', after: 'withdrawn 1 段（文字/链接保留，媒体 410）' },
    bytes: null,
  });

  // ---------- 阶段 5：同名演员隔离（独立上下文，同一独立 Chromium） ----------
  const actor4 = await login(actorBrowser, 'actor4', 'actor4', actorNet);
  const a4 = actor4.page;
  actorNet.phase = 'isolation';
  await a4.goto(`${BASE}/my-feedback`, { waitUntil: 'domcontentloaded' });
  await a4.waitForSelector('[data-testid="feedback-mine"]');
  const a4Empty = await a4.isVisible('[data-testid="feedback-empty"]');
  assert('同名另一位演员批准前无反馈', a4Empty, 'actor4（同名林知秋）看不到 actor3 的反馈');
  const crossMedia = await apiJson(a4, `/api/feedback/clips/${cA3Good.id}/media`);
  actorNet.markProbe(`${BASE}/api/feedback/clips/${cA3Good.id}/media`);
  const crossPacket = await apiJson(a4, '/api/feedback/packets/pkt-a3-1');
  actorNet.markProbe(`${BASE}/api/feedback/packets/pkt-a3-1`);
  assert('跨人取片段被拒(403)', crossMedia.status === 403, `actor4 取 actor3 片段 → ${crossMedia.status}`);
  assert('跨人取反馈包被拒(403)', crossPacket.status === 403, `actor4 取 pkt-a3-1 → ${crossPacket.status}`);

  // 批准 actor4 的包
  await judgePage.goto(`${BASE}/feedback`, { waitUntil: 'domcontentloaded' });
  await judgePage.click(`[data-testid="approve-pkt-a4-1"]`);
  await judgePage.waitForSelector(`[data-packet-id="pkt-a4-1"][data-packet-status="approved"]`,
    { timeout: 15000 });
  await a4.goto(`${BASE}/my-feedback`, { waitUntil: 'domcontentloaded' });
  await a4.waitForSelector(`[data-testid="my-clip-video-${cA4Good.id}"]`, { timeout: 15000 });
  const a4Body = await apiJson(a4, '/api/feedback/my');
  assert('actor4 仅见本人获准段',
    a4Body.body.packet.clips.length === 1 && a4Body.body.packet.clips[0].id === cA4Good.id,
    `actor4 片段=[${a4Body.body.packet.clips.map((c: any) => c.id).join(',')}]`);
  const a4ControlledAppHits = actorNet.appHits([cA4Bad.id]);
  assert('受控段对本人零请求', a4ControlledAppHits.length === 0,
    `应用自身请求中含 ${cA4Bad.id} 的数量=${a4ControlledAppHits.length}（不含安全探针）`);

  // ---------- 阶段 6：受控内容全程零请求/零动作审计 ----------
  const controlledIds = [cA3Bad.id, cA4Bad.id];
  const appControlledHits = actorNet.appHits(controlledIds);
  const probeRecs = actorNet.recs.filter((r) => actorNet.probes.has(r.url));
  // 被拒探针只允许返回 4xx（JSON 错误信封）；任何 2xx 都意味着受控/越权内容泄出
  const probesAllBlocked = probeRecs.length >= 2 && probeRecs.every((r) => r.status >= 400);
  const mediaProbeLeak = probeRecs.filter((r) => r.kind !== 'api' && r.status < 400);
  assert('不合规内容应用侧全程零请求', appControlledHits.length === 0,
    `演员浏览器应用请求中受控 id 命中=${appControlledHits.length}`);
  assert('安全探针全部被拦截（无媒体泄出）', probesAllBlocked && mediaProbeLeak.length === 0,
    `${probeRecs.length} 个探针状态=[${probeRecs.map((r) => r.status).join(',')}]，媒体类 2xx 泄出=${mediaProbeLeak.length}`);
  const allLinks: string[] = [];
  for (const p of [myBody.body.packet, a4Body.body.packet]) {
    for (const c of p.clips) if (c.linkUrl) allLinks.push(c.linkUrl);
  }
  assert('本人侧链接全部为站内白名单格式',
    allLinks.length > 0 && allLinks.every((u) => INTERNAL_RE.test(u) && !u.startsWith('http')),
    `链接样本=${allLinks[0]}`);

  // ---------- 阶段 7：单段替换（作用于已撤回段）：范围与等待 ----------
  judgeNet.phase = 'replace';
  await judgePage.goto(`${BASE}/feedback`, { waitUntil: 'domcontentloaded' });
  const beforeReplace = await apiJson(judgePage, '/api/feedback/packets/pkt-a3-1');
  const tR = Date.now();
  await judgePage.click(`[data-testid="replace-${cA3Good.id}"]`);
  await judgePage.waitForSelector(`[data-clip-id="${cA3Good.id}"][data-clip-status="replaced"]`,
    { timeout: 15000 });
  const replaceMs = Date.now() - tR;
  const afterReplace = await apiJson(judgePage, '/api/feedback/packets/pkt-a3-1');
  const newClip = afterReplace.body.packet.clips.find((c: any) => c.status === 'approved');
  assert('单段替换：旧段留痕、新段同序号获准',
    newClip && newClip.id !== cA3Good.id && newClip.clipNo === cA3Good.clipNo &&
    afterReplace.body.packet.clips.find((c: any) => c.id === cA3Good.id).status === 'replaced',
    `新段 ${newClip?.id} 获准，旧段 ${cA3Good.id} 置 replaced`);
  const newMediaProbe = await mediaProbe(judgePage, newClip.mediaUrl);
  timings.push({
    operation: '单段替换（撤回段）',
    apiMs: replaceMs,
    uiMs: null,
    scope: {
      packetId: 'pkt-a3-1（不变）',
      beforeClips: beforeReplace.body.packet.clips.length,
      afterClips: afterReplace.body.packet.clips.length,
      carried: '反馈包/文字说明/另一段全部不动，仅新增 1 段并旧段留痕',
      newClipBytes: newMediaProbe.totalBytes,
    },
    bytes: newMediaProbe.totalBytes,
  });
  // 本人侧：新段可播、旧段 403、历史文字保留
  actorNet.phase = 'after-replace';
  await a3.goto(`${BASE}/my-feedback`, { waitUntil: 'domcontentloaded' });
  await a3.waitForSelector(`[data-testid="my-clip-video-${newClip.id}"]`, { timeout: 15000 });
  await a3.waitForSelector(`[data-testid="my-replaced-${cA3Good.id}"]`, { timeout: 15000 });
  const oldNow403 = await apiJson(a3, `/api/feedback/clips/${cA3Good.id}/media`);
  actorNet.markProbe(`${BASE}/api/feedback/clips/${cA3Good.id}/media`);
  const newMedia200 = await mediaProbe(a3, newClip.mediaUrl);
  assert('替换后旧段媒体不可取得(4xx)、新段媒体可取(206)',
    (oldNow403.status === 403 || oldNow403.status === 410) && newMedia200.status === 206,
    `旧段=${oldNow403.status}（replaced 不可播放） 新段 Range 探测=${newMedia200.status}`);

  // ---------- 阶段 8：整份重发：范围与等待 ----------
  judgeNet.phase = 'resend';
  const tResend = Date.now();
  await judgePage.goto(`${BASE}/feedback`, { waitUntil: 'domcontentloaded' });
  await judgePage.click(`[data-testid="resend-pkt-a3-1"]`);
  // 旧包变 superseded，出现新草稿
  await judgePage.waitForSelector(`[data-packet-id="pkt-a3-1"][data-packet-status="superseded"]`,
    { timeout: 15000 });
  const resendMs = Date.now() - tResend;
  const drafts = await apiJson(judgePage, '/api/feedback/packets');
  const newPacket = drafts.body.packets.find(
    (p: any) => p.replacesPacketId === 'pkt-a3-1' && p.status === 'draft',
  );
  assert('整份重发：旧包作废、新包草稿',
    !!newPacket && newPacket.clips.length === 1 && newPacket.clips[0].status === 'approved',
    `新包 ${newPacket?.id} 仅携带仍获准片段 ${newPacket?.clips.length} 段（受控/撤回/替换历史均丢弃）`);
  assert('重发复制全部文字说明',
    newPacket.note === beforeReplace.body.packet.note,
    '新包 note 与旧包逐字一致');
  // 重发审核窗口：本人暂无 approved 包，旧包直取 403
  actorNet.phase = 'resend-window';
  const midView = await apiJson(a3, '/api/feedback/my');
  const oldPacketProbe = await apiJson(a3, '/api/feedback/packets/pkt-a3-1');
  actorNet.markProbe(`${BASE}/api/feedback/packets/pkt-a3-1`);
  assert('重发窗口本人取不到旧包',
    midView.body.packet === null && oldPacketProbe.status === 403,
    `/my反馈=${midView.body.packet === null ? 'null' : '非空'}，旧包直取=${oldPacketProbe.status}`);
  // 批准新包
  const tReApprove = Date.now();
  await judgePage.click(`[data-testid="approve-${newPacket.id}"]`);
  await judgePage.waitForSelector(`[data-packet-id="${newPacket.id}"][data-packet-status="approved"]`,
    { timeout: 15000 });
  const reApproveMs = Date.now() - tReApprove;
  await a3.waitForFunction(
    async (pid) => (await (await fetch('/api/feedback/my')).json()).packet?.id === pid,
    newPacket.id,
    { timeout: 8000, polling: 50 },
  );
  await a3.goto(`${BASE}/my-feedback`, { waitUntil: 'domcontentloaded' });
  const finalView = await apiJson(a3, '/api/feedback/my');
  assert('重发批准后本人只见新包获准段',
    finalView.body.packet.id === newPacket.id && finalView.body.packet.clips.length === 1 &&
    finalView.body.packet.clips[0].id === newPacket.clips[0].id,
    `本人当前包=${finalView.body.packet.id}，片段=${finalView.body.packet.clips[0].id}`);
  const resendMediaProbe = await mediaProbe(judgePage, finalView.body.packet.clips[0].mediaUrl);
  timings.push({
    operation: '整份重发 + 再批准',
    apiMs: resendMs,
    uiMs: reApproveMs,
    scope: {
      oldPacket: 'pkt-a3-1 → superseded（本人任何访问不可取得）',
      newPacket: newPacket.id,
      carriedClips: 1,
      dropped: ['controlled 受控段', 'withdrawn/replaced 历史段'],
      noteCopied: true,
      newClipBytes: resendMediaProbe.totalBytes,
    },
    bytes: resendMediaProbe.totalBytes,
  });

  // ---------- 网络审计汇总 ----------
  const actorAll = actorNet.recs;
  const controlledLeaks = actorNet.appHits(controlledIds);
  const mediaBytes = actorAll.filter((r) => r.kind === 'media').reduce((a, r) => a + r.bytes, 0);
  const clipBytes = actorAll.filter((r) => r.kind === 'clip-media').reduce((a, r) => a + r.bytes, 0);
  const apiBytes = actorAll.filter((r) => r.kind === 'api').reduce((a, r) => a + r.bytes, 0);

  // ---------- 报告 ----------
  const report = {
    generatedAt: new Date().toISOString(),
    browsers: {
      judge: '独立 Chromium 实例 A（judge1，预览/批准/撤回/替换/重发）',
      actor: '独立 Chromium 实例 B（actor3/actor4 独立上下文，本人查看）',
    },
    assertions,
    timings,
    network: {
      totalRecs: actorAll.length,
      mediaBytes,
      clipMediaBytes: clipBytes,
      apiBytes,
      controlledLeakCount: controlledLeaks.length,
      byPhase: [...new Set(actorAll.map((r) => r.phase))].map((ph) => ({
        phase: ph,
        requests: actorNet.phaseReqs(ph).length,
        bytes: actorNet.phaseReqs(ph).reduce((a, r) => a + r.bytes, 0),
      })),
    },
  };
  fs.writeFileSync(path.join(REPORT_DIR, 'feedback-report.json'), JSON.stringify(report, null, 2));

  const md = [
    '# 选角反馈流程 E2E 验证报告（独立双 Chromium）',
    '',
    `- 时间：${report.generatedAt}`,
    `- 评委浏览器：${report.browsers.judge}`,
    `- 候选人浏览器：${report.browsers.actor}`,
    '',
    '## 断言',
    ...assertions.map((a) => `- ${a.ok ? '✅' : '❌'} **${a.name}** — ${a.detail}`),
    '',
    '## 整份重发 vs 单段替换：内容范围与等待',
    '| 操作 | API 等待(ms) | UI 等待(ms) | 媒体字节 | 内容范围 |',
    '|---|---|---|---|---|',
    ...timings.map((t) =>
      `| ${t.operation} | ${t.apiMs ?? '—'} | ${t.uiMs ?? '—'} | ${t.bytes ?? '—'} | ${JSON.stringify(t.scope)} |`,
    ),
    '',
    '## 候选人浏览器网络审计',
    `- 总请求 ${report.network.totalRecs}；/media 字节 ${mediaBytes}；片段媒体字节 ${clipBytes}；API 字节 ${apiBytes}`,
    `- 受控不合规片段 id 网络命中：**${controlledLeaks.length}**（要求 0）`,
    '',
    '| 阶段 | 请求数 | 字节 |',
    '|---|---|---|',
    ...report.network.byPhase.map((p) => `| ${p.phase} | ${p.requests} | ${p.bytes} |`),
    '',
  ].join('\n');
  fs.writeFileSync(path.join(REPORT_DIR, 'feedback-report.md'), md);

  const failed = assertions.filter((a) => !a.ok);
  console.log(`\n== 反馈流程：${assertions.length - failed.length}/${assertions.length} 断言通过 ==`);
  console.log(`报告: ${path.join(REPORT_DIR, 'feedback-report.md')}`);
  await judgeBrowser.close();
  await actorBrowser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (e) => {
  console.error('反馈 E2E 失败:', e);
  process.exit(2);
});
