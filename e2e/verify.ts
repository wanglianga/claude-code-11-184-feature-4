/**
 * 评阅台端到端验证（新 Chromium，6 Mbps / 100ms RTT）。
 *
 * 场景：评委打开侠客沈青的两份对照样片，先在邻近位置反复拖动（5 个落点），
 * 再跳几个远处（3 个落点），换片对照（2 个落点）后返回，连续播放 5 秒；
 * 每个落点停留 250ms 检查预览，松手后计时到帧码显示落点画面（≤1.6s）。
 * 留两条评语后退出。全程统计 /media/ 线网字节（预算 36 MiB），
 * 未选择的第三份样片（老者周翁）必须零下载。
 * 之后用两条评语查回真实画面/原片/角色说明；演员补交 v2 后旧评语不得改写。
 */
import { chromium, type Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const ROOT = path.resolve(import.meta.dirname, '..');
const REPORT_DIR = path.join(ROOT, 'e2e', 'report');
const V1 = 'sub-xiake-a1-v1';
const V2 = 'sub-xiake-a2-v1';
const V3 = 'sub-laozhe-a1-v1';
const BUDGET = 36 * 1024 * 1024;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pageRef: Page | null = null;

// ---------- 注入页面的帧码解码器（与 web/src/framecode.ts 同规范，独立实现） ----------
const DECODE_INIT = `(() => {
  const FC = { x: 648, y: 996, block: 48, count: 26, fps: 30 };
  function decodeFrom(source, w, h) {
    const c = document.createElement('canvas');
    c.width = 1920; c.height = 1080;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, 1920, 1080);
    const bits = [];
    for (let i = 0; i < FC.count; i++) {
      const d = ctx.getImageData(FC.x + i * FC.block + 20, FC.y + 20, 8, 8).data;
      let sum = 0;
      for (let j = 0; j < d.length; j += 4) sum += (d[j] + d[j+1] + d[j+2]) / 3;
      bits.push(sum / (d.length / 4) > 128 ? 1 : 0);
    }
    if (bits[0] !== 1 || bits[1] !== 0) return null;
    let f = 0;
    for (let i = 2; i < bits.length; i++) f = f * 2 + bits[i];
    return f / FC.fps;
  }
  window.__fcDecodeVideo = () => {
    const v = document.querySelector('video');
    if (!v || v.readyState < 2) return null;
    try { return decodeFrom(v); } catch (e) { return null; }
  };
  window.__fcDecodeImage = (img) => {
    try { return decodeFrom(img); } catch (e) { return null; }
  };
})();`;

// ---------- 指标收集 ----------
type MediaRec = { url: string; bytes: number; phase: string; ts: number };
const mediaRecs: MediaRec[] = [];
let currentPhase = 'boot';

interface Landing {
  phase: string;
  video: string;
  nominal: number;
  target: number;
  previewOk: boolean;
  previewMs: number;
  previewTime: number | null;
  settleMs: number;
  decoded: number | null;
  frameOk: boolean;
}
const landings: Landing[] = [];
const assertions: { name: string; ok: boolean; detail: string }[] = [];
const assert = (name: string, ok: boolean, detail: string) => {
  assertions.push({ name, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${name}: ${detail}`);
};

function phaseBytes(phase: string | string[]) {
  const set = Array.isArray(phase) ? phase : [phase];
  return mediaRecs.filter((r) => set.includes(r.phase)).reduce((a, r) => a + r.bytes, 0);
}
const mib = (n: number) => (n / 1024 / 1024).toFixed(2);

// ---------- 页面操作 ----------
async function login(page: Page, username: string, password: string) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('[data-testid="login-username"]', username);
  await page.fill('[data-testid="login-password"]', password);
  await page.click('[data-testid="login-submit"]');
  await page.waitForSelector('[data-testid="whoami"]', { timeout: 30000 });
}

async function openReview(page: Page, id: string) {
  await page.goto(`${BASE}/review/${id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="video"]', { timeout: 30000 });
  await page.waitForFunction(
    () => {
      const v = document.querySelector('video');
      return v && Number.isFinite(v.duration) && v.duration > 0;
    },
    undefined,
    { timeout: 60000 },
  );
  await page.waitForSelector(`[data-player-id="${id}"][data-sprites-ready="true"]`, {
    timeout: 90000,
  });
}

async function waitPlayerReady(page: Page, id: string) {
  await page.waitForSelector(`[data-player-id="${id}"]`, { timeout: 30000 });
  await page.waitForFunction(
    () => {
      const v = document.querySelector('video');
      return v && Number.isFinite(v.duration) && v.duration > 0;
    },
    undefined,
    { timeout: 60000 },
  );
  await page.waitForSelector(`[data-player-id="${id}"][data-sprites-ready="true"]`, {
    timeout: 90000,
  });
}

async function dragAndSettle(page: Page, nominal: number, video: string, phase: string) {
  const bar = page.locator('[data-testid="scrub-bar"]');
  const box = (await bar.boundingBox())!;
  const dur = await page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).duration);
  const x = box.x + (box.width * nominal) / dur;
  const y = box.y + box.height / 2;

  await page.mouse.move(x - 24, y, { steps: 2 });
  await page.mouse.down();
  await page.mouse.move(x, y, { steps: 3 });

  // 停留 250ms：期间应出现对应预览
  const t0 = Date.now();
  let previewOk = false;
  let previewMs = -1;
  let previewTime: number | null = null;
  while (Date.now() - t0 < 250) {
    const st = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="scrub-thumb"]');
      if (!el) return null;
      return {
        ready: el.getAttribute('data-preview-ready') === 'true',
        time: Number(el.getAttribute('data-preview-time')),
      };
    });
    if (st && st.ready && Math.abs(st.time - nominal) <= 0.6) {
      previewOk = true;
      previewMs = Date.now() - t0;
      previewTime = st.time;
      break;
    }
    await sleep(15);
  }
  const remain = 250 - (Date.now() - t0);
  if (remain > 0) await sleep(remain);
  await page.mouse.up();
  await sleep(30);

  // 松手后：进度条已到位，画面可能还在别处；等帧码显示真正落点
  const target = await page.evaluate(
    () => (document.querySelector('video') as HTMLVideoElement).currentTime,
  );
  const t1 = Date.now();
  let settleMs = -1;
  let decoded: number | null = null;
  while (Date.now() - t1 < 4000) {
    decoded = await page.evaluate(() => (window as any).__fcDecodeVideo());
    if (decoded !== null && Math.abs(decoded - target) <= 0.2) {
      settleMs = Date.now() - t1;
      break;
    }
    await sleep(40);
  }
  const rec: Landing = {
    phase, video, nominal, target,
    previewOk, previewMs, previewTime,
    settleMs, decoded,
    frameOk: settleMs >= 0,
  };
  landings.push(rec);
  console.log(
    `  [${phase}] 落点 ${nominal.toFixed(1)}s -> 目标 ${target.toFixed(2)}s | ` +
      `预览 ${previewOk ? `${previewMs}ms` : '未出现'} | 落画 ${settleMs >= 0 ? `${settleMs}ms` : '超时'} (帧码 ${decoded?.toFixed(2) ?? '—'})`,
  );
  return rec;
}

async function captureAndComment(page: Page, text: string) {
  const before = await currentCommentIds(page);
  await page.click('[data-testid="capture-frame"]');
  await page.waitForSelector('[data-testid="capture-thumb"]', { timeout: 10000 });
  const info = await page.textContent('[data-testid="capture-info"]');
  await page.fill('[data-testid="comment-text"]', text);
  await page.click('[data-testid="submit-comment"]');
  await page.waitForSelector('[data-testid="toast"]', { timeout: 15000 });
  // 等列表刷新出新增评语（条数比之前 +1）
  await page.waitForFunction(
    (n) =>
      document.querySelectorAll('[data-testid="comment-list"] [data-comment-id]').length >= n,
    before.length + 1,
    { timeout: 15000 },
  );
  const after = await currentCommentIds(page);
  const newIds = after.filter((i) => !before.includes(i));
  return { info: info ?? '', newIds };
}

async function currentCommentIds(page: Page): Promise<string[]> {
  return page.$$eval('[data-testid="comment-list"] [data-comment-id]', (els) =>
    els.map((e) => e.getAttribute('data-comment-id')!),
  );
}

// ---------- 主流程 ----------
async function main() {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  pageRef = page;
  await page.addInitScript(DECODE_INIT);

  // 网络：6 Mbps 下行 / 100ms RTT（新 Chromium CDP 节流）
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 100,
    downloadThroughput: (6 * 1024 * 1024) / 8,
    uploadThroughput: (2 * 1024 * 1024) / 8,
  });
  const pending = new Map<string, string>();
  cdp.on('Network.requestWillBeSent', (e: any) => {
    pending.set(e.requestId, e.request.url);
  });
  cdp.on('Network.loadingFinished', (e: any) => {
    const url = pending.get(e.requestId);
    pending.delete(e.requestId);
    if (url && url.includes('/media/')) {
      mediaRecs.push({ url, bytes: e.encodedDataLength, phase: currentPhase, ts: Date.now() });
    }
  });

  const t0 = Date.now();
  console.log('== 登录评委并打开首份样片 ==');
  await login(page, 'judge1', 'judge1');

  currentPhase = 'init';
  await openReview(page, V1);

  console.log('== 近处回跳（5 个落点，各停 250ms） ==');
  currentPhase = 'near';
  for (const t of [112.3, 116.7, 121.2, 125.8, 130.4]) {
    await dragAndSettle(page, t, V1, 'near');
  }

  console.log('== 远处查看（3 个落点） ==');
  currentPhase = 'far';
  for (const t of [24.6, 431.7, 250.5]) {
    await dragAndSettle(page, t, V1, 'far');
  }

  console.log('== 在 250.5s 落点留第 1 条评语 ==');
  currentPhase = 'comment';
  const c1 = await captureAndComment(
    page,
    '04:10.500 饮酒入喉与前一拍举杯邀月衔接自然，眼神到位（帧码核对）。',
  );
  const cap1 = c1.info;

  console.log('== 换片对照另一位演员（2 个落点） ==');
  currentPhase = 'far';
  await page.click(`[data-peer-id="${V2}"]`);
  await waitPlayerReady(page, V2);
  for (const t of [250.5, 118.9]) {
    await dragAndSettle(page, t, V2, 'far');
  }

  console.log('== 返回首份样片，连续播放 5 秒 ==');
  await page.click(`[data-peer-id="${V1}"]`);
  await waitPlayerReady(page, V1);
  currentPhase = 'playback';
  const playStart = Date.now();
  let underruns = 0;
  await page.evaluate(() => {
    (window as any).__underruns = 0;
    document.querySelector('video')!.addEventListener('waiting', () => {
      (window as any).__underruns += 1;
    });
  });
  await page.click('[data-testid="playpause"]');
  await page.waitForFunction(() => !(document.querySelector('video') as HTMLVideoElement).paused, undefined, {
    timeout: 15000,
  });
  const playStartupMs = Date.now() - playStart;
  const tPlay = await page.evaluate(
    () => (document.querySelector('video') as HTMLVideoElement).currentTime,
  );
  await page.waitForFunction(
    (t0) => (document.querySelector('video') as HTMLVideoElement).currentTime - t0 >= 5.0,
    tPlay,
    { timeout: 30000 },
  );
  const playWallMs = Date.now() - playStart;
  underruns = await page.evaluate(() => (window as any).__underruns);
  await page.click('[data-testid="playpause"]'); // 暂停
  console.log(`  连续播放 5s：启动 ${playStartupMs}ms，墙钟 ${playWallMs}ms，欠载 ${underruns} 次`);

  console.log('== 拉回 121.2s 留第 2 条评语 ==');
  currentPhase = 'comment';
  await dragAndSettle(page, 121.2, V1, 'comment');
  const c2 = await captureAndComment(
    page,
    '02:01.200 云剑回旋节奏稳，提示词出现后入戏快（帧码核对）。',
  );
  const cap2 = c2.info;
  const commentIds = [...c1.newIds, ...c2.newIds];

  console.log('== 离开（退出登录），关闭流量预算窗口 ==');
  await page.click('text=退出登录');
  await page.waitForSelector('[data-testid="login-submit"]', { timeout: 15000 });
  const sessionMs = Date.now() - t0;

  // ---------- 预算与落点断言 ----------
  const budgetPhases = ['init', 'near', 'far', 'playback', 'comment'];
  const totalBytes = phaseBytes(budgetPhases);
  const v3Bytes = mediaRecs.filter((r) => r.url.includes(V3)).reduce((a, r) => a + r.bytes, 0);
  const measured = landings.filter((l) => l.phase === 'near' || l.phase === 'far');
  const previewHits = measured.filter((l) => l.previewOk).length;
  const settleFails = measured.filter((l) => !l.frameOk || l.settleMs > 1600);

  assert('预览250ms', previewHits >= 8, `${previewHits}/10 个落点在 250ms 停留内出现对应预览`);
  assert(
    '落画1.6s',
    settleFails.length === 0,
    settleFails.length === 0
      ? `10/10 落点松手后 ≤1.6s 显示落点画面（最大 ${Math.max(...measured.map((l) => l.settleMs))}ms）`
      : `${settleFails.length} 个落点超时或帧码不符: ${settleFails.map((l) => l.nominal).join(',')}`,
  );
  assert('流量预算36MiB', totalBytes <= BUDGET, `会话媒体+预览响应 ${mib(totalBytes)} MiB / 上限 36 MiB`);
  assert('第三份零下载', v3Bytes === 0, `未选择样片(${V3})线网字节 ${v3Bytes}`);

  // ---------- 阶段 2：评语查回 ----------
  console.log('== 用两条评语查回真实画面、原片和角色说明 ==');
  currentPhase = 'phase2';
  await login(page, 'judge1', 'judge1');
  const commentMeta: any[] = [];
  for (const cid of commentIds.slice(0, 2)) {
    const meta = await page.evaluate(async (id) => {
      const r = await fetch(`/api/comments/${id}`, { credentials: 'same-origin' });
      return r.json();
    }, cid);
    commentMeta.push(meta);
    await page.goto(`${BASE}/comments/${cid}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="comment-frame"]', { timeout: 30000 });
    // 真实画面：帧图可加载且帧码 == 评语记录的画面时点
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="comment-frame"]') as HTMLImageElement).complete,
      undefined,
      { timeout: 30000 },
    );
    const decodedImg = await page.evaluate(
      () => (window as any).__fcDecodeImage(document.querySelector('[data-testid="comment-frame"]')),
    );
    const ft = meta.comment.frameTimeSec;
    assert(
      `评语帧图帧码(${cid.slice(0, 12)})`,
      decodedImg !== null && ft !== null && Math.abs(decodedImg - ft) <= 0.05,
      `帧图帧码 ${decodedImg?.toFixed(3)}s vs 记录 ${ft?.toFixed(3)}s`,
    );
    // 版次与角色说明
    const versionText = await page.textContent('[data-testid="comment-version"]');
    const roleDescVisible = await page.isVisible('[data-testid="comment-role-desc"]');
    assert(`评语版次(${cid.slice(0, 12)})`, versionText?.includes('v1') ?? false, `页面显示 ${versionText?.trim()}`);
    assert(`角色说明可查(${cid.slice(0, 12)})`, roleDescVisible, '角色说明在评语详情页可见');
    // 原片：跳转对应版次并定位到评语时点
    await page.click('[data-testid="open-origin"]');
    await page.waitForSelector('[data-testid="video"]', { timeout: 30000 });
    await page.waitForFunction(
      () => {
        const v = document.querySelector('video');
        return v && v.readyState >= 2;
      },
      undefined,
      { timeout: 60000 },
    );
    let dv: number | null = null;
    const tWait = Date.now();
    while (Date.now() - tWait < 8000) {
      dv = await page.evaluate(() => (window as any).__fcDecodeVideo());
      if (dv !== null && Math.abs(dv - meta.comment.timeSec) <= 0.2) break;
      await sleep(50);
    }
    assert(
      `原片定位(${cid.slice(0, 12)})`,
      dv !== null && Math.abs(dv - meta.comment.timeSec) <= 0.2,
      `原片画面帧码 ${dv?.toFixed(2)}s vs 评语时点 ${meta.comment.timeSec.toFixed(2)}s`,
    );
    // 下载原片链接有效（HEAD，不下载）
    const headOk = await page.evaluate(async (url) => {
      const r = await fetch(url, { method: 'HEAD', credentials: 'same-origin' });
      return r.ok && Number(r.headers.get('content-length')) > 70 * 1024 * 1024;
    }, meta.submission.originalUrl);
    assert(`原片可下载且≥70MiB(${cid.slice(0, 12)})`, headOk, `HEAD ${meta.submission.originalUrl}`);
  }

  // ---------- 阶段 2b：复试邀请 ----------
  console.log('== 发送复试邀请 ==');
  await page.goto(`${BASE}/review/${V1}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="invite-text"]', { timeout: 30000 });
  await page.fill('[data-testid="invite-text"]', '形体与节奏符合角色设定，邀请参加复试（下周三前）。');
  await page.click('[data-testid="send-invite"]');
  await page.waitForSelector('[data-testid="toast"]', { timeout: 15000 });

  // ---------- 阶段 3：演员侧 + 后补素材不改写旧评语 ----------
  console.log('== 演员查看匿名评语/邀请，补交 v2 并撤回 ==');
  currentPhase = 'phase3';
  await page.click('text=退出登录');
  await page.waitForSelector('[data-testid="login-submit"]', { timeout: 15000 });
  await login(page, 'actor1', 'actor1');
  // 演员端数据异步加载，等匿名评语与邀请真正渲染
  await page.waitForFunction(
    () => document.querySelector('[data-testid="actor-comments"]')?.textContent?.includes('匿名评委'),
    undefined,
    { timeout: 30000 },
  );
  await page.waitForFunction(
    () => document.querySelector('[data-testid="actor-invitations"]')?.textContent?.includes('复试'),
    undefined,
    { timeout: 30000 },
  );
  const actorCommentsHtml = await page.innerHTML('[data-testid="actor-comments"]');
  assert(
    '评语对演员匿名',
    actorCommentsHtml.includes('匿名评委') && !actorCommentsHtml.includes('评委·周'),
    '演员端评语落款为匿名评委，无评委姓名',
  );
  const inviteHtml = await page.innerHTML('[data-testid="actor-invitations"]');
  assert('复试邀请送达', inviteHtml.includes('匿名评委') && inviteHtml.includes('复试'), '演员收到匿名复试邀请');

  // 后补素材：上传新版次（版本号不限定，按差集识别新行）
  const v2clip = path.join(ROOT, 'media', 'incoming', 'xiake-a1-v2.mp4');
  assert('v2上传片已生成', fs.existsSync(v2clip), v2clip);
  const beforeSubIds = await page.$$eval(
    '[data-testid="my-submissions"] tr[data-submission-id]',
    (els) => els.map((e) => e.getAttribute('data-submission-id')!),
  );
  await page.selectOption('[data-testid="role-select"]', 'xiake');
  await page.setInputFiles('[data-testid="file-input"]', v2clip);
  await page.click('[data-testid="upload-btn"]');
  let v2Id: string | null = null;
  {
    const t0up = Date.now();
    while (Date.now() - t0up < 180000) {
      const rows = await page.$$eval(
        '[data-testid="my-submissions"] tr[data-submission-id]',
        (els) =>
          els.map((e) => ({
            id: e.getAttribute('data-submission-id')!,
            status: e.getAttribute('data-status'),
          })),
      );
      const fresh = rows.find((r) => !beforeSubIds.includes(r.id));
      if (fresh && fresh.status === 'ready') {
        v2Id = fresh.id;
        break;
      }
      if (fresh && fresh.status === 'failed') break;
      await sleep(1500);
    }
  }
  assert('新版次上架', v2Id !== null, `新提交 ${v2Id ?? '未出现'} 转码完成`);
  console.log(`  新版次已上架: ${v2Id}`);

  // 后补素材后旧评语不应改写（与阶段2记录对比）
  const metaAfter = await page.evaluate(async (id) => {
    const r = await fetch(`/api/comments/${id}`, { credentials: 'same-origin' });
    return r.json();
  }, commentIds[0]);
  const before = commentMeta[0];
  assert(
    '后补素材不改写旧评语',
    metaAfter.comment.frameUrl === before.comment.frameUrl &&
      metaAfter.comment.timeSec === before.comment.timeSec &&
      metaAfter.submission.version === 1 &&
      metaAfter.submission.id === before.submission.id,
    `旧评语仍指向 v1 (${before.submission.id}) 帧图 ${before.comment.frameUrl}`,
  );

  // 撤回新版次
  if (v2Id) {
    await page.click(`[data-testid="withdraw-${v2Id}"]`);
    await page.waitForSelector(`tr[data-submission-id="${v2Id}"][data-status="withdrawn"]`, {
      timeout: 15000,
    });
  }
  // 评委列表不再出现新版次
  await page.click('text=退出登录');
  await page.waitForSelector('[data-testid="login-submit"]', { timeout: 15000 });
  await login(page, 'judge1', 'judge1');
  await page.goto(`${BASE}/judge`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="judge-comments"]', { timeout: 30000 });
  const v2Visible = v2Id ? await page.$(`[data-submission-id="${v2Id}"]`) : null;
  assert('撤回后评委不可见', v2Id !== null && v2Visible === null, `新版次 (${v2Id}) 已撤回，评委列表不可见`);

  // ---------- 样片规格 ----------
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'media', 'manifest.json'), 'utf8'));
  const sizesOk = manifest.videos.every(
    (v: any) =>
      v.originalBytes >= 70 * 1024 * 1024 &&
      fs.statSync(path.join(ROOT, 'media', v.original)).size >= 70 * 1024 * 1024,
  );
  assert(
    '样片规格',
    manifest.videos.length === 3 && sizesOk && manifest.videos.every((v: any) => v.durationSec === 480),
    `3 份 1920x1080/480s 样片，原始媒体各 ${manifest.videos.map((v: any) => mib(v.originalBytes)).join('/')} MiB`,
  );
  const prompts = JSON.parse(fs.readFileSync(path.join(ROOT, 'media-gen', 'prompts.json'), 'utf8'));
  const times = prompts.xiake.prompts.map((p: [number, string]) => p[0]);
  const hasSubSecond = times.some((t: number, i: number) => i > 0 && t - times[i - 1] < 1);
  assert('亚秒动作对', hasSubSecond, '提示词脚本含相距 <1s 的不同动作（250.0s/250.5s/251.0s）');

  // ---------- 报告 ----------
  const phaseReport = ['near', 'far', 'playback'].map((p) => {
    const ls = landings.filter((l) => l.phase === p);
    return {
      phase: p,
      landings: ls.length,
      previewHits: ls.filter((l) => l.previewOk).length,
      settleMs: ls.map((l) => l.settleMs),
      maxSettleMs: ls.length ? Math.max(...ls.map((l) => l.settleMs)) : null,
      mediaBytes: phaseBytes(p),
    };
  });
  const report = {
    generatedAt: new Date().toISOString(),
    network: '6 Mbps 下行 / 100ms RTT / Chromium (Playwright)',
    sessionMs,
    assertions,
    landings,
    phases: phaseReport,
    playback: { startupMs: playStartupMs, wallMs: playWallMs, underruns },
    bytes: {
      budget: totalBytes,
      budgetLimit: BUDGET,
      byPhase: Object.fromEntries(
        [...new Set(mediaRecs.map((r) => r.phase))].map((p) => [p, phaseBytes(p)]),
      ),
      thirdVideoBytes: v3Bytes,
      requests: mediaRecs.length,
    },
    captureInfo: [cap1, cap2],
  };
  fs.writeFileSync(path.join(REPORT_DIR, 'report.json'), JSON.stringify(report, null, 2));

  const md = [
    '# 评阅台 E2E 验证报告',
    '',
    `- 时间：${report.generatedAt}`,
    `- 网络：${report.network}`,
    `- 会话用时：${(sessionMs / 1000).toFixed(0)}s`,
    '',
    '## 断言',
    ...assertions.map((a) => `- ${a.ok ? '✅' : '❌'} **${a.name}** — ${a.detail}`),
    '',
    '## 十个落点',
    '| 阶段 | 片 | 落点(s) | 目标(s) | 预览(ms) | 落画(ms) | 帧码(s) |',
    '|---|---|---|---|---|---|---|',
    ...landings.map(
      (l) =>
        `| ${l.phase} | ${l.video} | ${l.nominal} | ${l.target.toFixed(2)} | ` +
        `${l.previewOk ? l.previewMs : '✗'} | ${l.settleMs >= 0 ? l.settleMs : '超时'} | ${l.decoded?.toFixed(2) ?? '—'} |`,
    ),
    '',
    '## 分阶段等待与响应体',
    '| 阶段 | 落点数 | 预览命中 | 最大落画(ms) | 媒体响应体 |',
    '|---|---|---|---|---|',
    ...phaseReport.map(
      (p) =>
        `| ${p.phase} | ${p.landings} | ${p.previewHits} | ${p.maxSettleMs ?? '—'} | ${mib(p.mediaBytes)} MiB |`,
    ),
    '',
    `- 连续播放 5s：启动 ${playStartupMs}ms，墙钟 ${playWallMs}ms，欠载 ${underruns} 次，播放期媒体 ${mib(phaseBytes('playback'))} MiB`,
    `- 预算窗口媒体+预览响应体合计：**${mib(totalBytes)} MiB**（上限 36 MiB）`,
    `- 未选择第三份样片线网字节：**${v3Bytes}**`,
    `- 媒体请求数：${mediaRecs.length}`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(REPORT_DIR, 'report.md'), md);

  const failed = assertions.filter((a) => !a.ok);
  console.log(`\n== 完成：${assertions.length - failed.length}/${assertions.length} 断言通过 ==`);
  console.log(`报告: ${path.join(REPORT_DIR, 'report.md')}`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (e) => {
  console.error('E2E 失败:', e);
  try {
    if (pageRef) {
      fs.mkdirSync(REPORT_DIR, { recursive: true });
      await pageRef.screenshot({ path: path.join(REPORT_DIR, 'failure.png'), fullPage: true });
      console.error(`失败截图: ${path.join(REPORT_DIR, 'failure.png')}`);
    }
  } catch {
    /* ignore */
  }
  process.exit(2);
});
