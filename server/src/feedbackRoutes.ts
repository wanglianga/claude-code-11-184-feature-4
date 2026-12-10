import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SessionUser } from './auth.js';
import { one, query } from './db.js';
import { MEDIA_ROOT } from './media.js';
import { resetFeedbackSeed } from './feedbackSeed.js';

/**
 * 选角反馈：组内预览 → 确认批准 → 本人查看 → 单段撤回 / 单段替换 / 整份重发。
 *
 * 可见性底线：
 * - 草稿（draft）仅评委可见；演员只能看到 status='approved' 的最新包，
 *   被整份重发取代的旧包（superseded）任何访问都取不到。
 * - 演员侧只下发 compliant=true 且 status='approved' 的片段；受控不合规片段
 *   没有媒体文件、没有链接，序列化时也永不下发 mediaUrl —— 前端无 URL 则无请求。
 * - 片段媒体走本模块鉴权后再吐字节（不落在公开 /media 静态目录的信任面内）：
 *   撤回 → 410，越权/受控/替换 → 403。
 */

const INTERNAL_LINK_RE = /^\/play\/[A-Za-z0-9_-]+(?:\?t=\d+(?:\.\d+)?)?$/;

/** 站内时点链接白名单：只允许同源 /play/<submissionId>?t=<sec>，拒绝一切外站/协议相对 URL。 */
export function isInternalLink(url: string): boolean {
  return INTERNAL_LINK_RE.test(url) && !url.includes('//') && !url.includes('\\');
}

interface ClipRow {
  id: string;
  packet_id: string;
  title: string;
  clip_no: number;
  note: string;
  compliant: boolean;
  status: 'approved' | 'withdrawn' | 'replaced' | 'controlled';
  media_path: string | null;
  link_url: string | null;
  link_time_sec: number | null;
  source_submission_id: string | null;
  replaced_by_clip_id: string | null;
}

interface PacketRow {
  id: string;
  actor_id: string;
  created_by: string;
  status: 'draft' | 'approved' | 'superseded';
  note: string;
  replaces_packet_id: string | null;
  approved_at: Date | null;
  created_at: Date;
  actor_name?: string;
  actor_username?: string;
}

function clipJson(c: ClipRow, viewer: SessionUser) {
  const playable = c.compliant && c.status === 'approved' && !!c.media_path;
  return {
    id: c.id,
    packetId: c.packet_id,
    title: c.title,
    clipNo: c.clip_no,
    note: c.note,
    compliant: c.compliant,
    status: c.status,
    // 站内时点链接仅合规片段持有；受控片段库里就是 NULL
    linkUrl: c.compliant ? c.link_url : null,
    linkTimeSec: c.compliant ? c.link_time_sec : null,
    sourceSubmissionId: c.compliant ? c.source_submission_id : null,
    replacedByClipId: c.replaced_by_clip_id,
    // 仅合规且在架片段给出可请求 URL；受控/撤回/替换段均为 null（无 URL 则无请求）
    mediaUrl: playable ? `/api/feedback/clips/${c.id}/media` : null,
    viewerRole: viewer.role,
  };
}

function packetJson(p: PacketRow, clips: ClipRow[], viewer: SessionUser) {
  return {
    id: p.id,
    status: p.status,
    note: p.note,
    createdAt: p.created_at,
    approvedAt: p.approved_at,
    replacesPacketId: p.replaces_packet_id,
    actor: {
      id: p.actor_id,
      username: p.actor_username,
      displayName: p.actor_name,
    },
    clips: clips.map((c) => clipJson(c, viewer)),
  };
}

const PACKET_SELECT = `
  SELECT p.*, u.username AS actor_username, u.display_name AS actor_name
  FROM feedback_packets p JOIN users u ON u.id = p.actor_id
`;

async function loadPacket(id: string): Promise<PacketRow | null> {
  return one<PacketRow>(`${PACKET_SELECT} WHERE p.id = $1`, [id]);
}

async function loadClips(packetId: string): Promise<ClipRow[]> {
  return query<ClipRow>(
    'SELECT * FROM feedback_clips WHERE packet_id = $1 ORDER BY clip_no, created_at',
    [packetId],
  );
}

/** 鉴权通过后按 Range 吐片段字节（webm 8s，支持拖动）。 */
function sendMediaFile(reply: FastifyReply, filePath: string) {
  const stat = fs.statSync(filePath);
  const range = String(reply.request.headers.range ?? '');
  const m = /^bytes=(\d*)-(\d*)/.exec(range);
  reply.header('Accept-Ranges', 'bytes');
  reply.header('Cache-Control', 'private, no-transform, max-age=60');
  reply.header('Content-Type', 'video/webm');
  if (m) {
    const start = m[1] ? Number(m[1]) : 0;
    let end = m[2] ? Number(m[2]) : stat.size - 1;
    if (!Number.isFinite(end) || end >= stat.size) end = stat.size - 1;
    reply.code(206);
    reply.header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    reply.header('Content-Length', end - start + 1);
    return reply.send(fs.createReadStream(filePath, { start, end }));
  }
  reply.header('Content-Length', stat.size);
  return reply.send(fs.createReadStream(filePath));
}

export function registerFeedbackRoutes(
  app: FastifyInstance,
  requireUser: (req: FastifyRequest, reply: FastifyReply) => SessionUser | null,
  requireRole: (
    req: FastifyRequest,
    reply: FastifyReply,
    role: 'actor' | 'judge',
  ) => SessionUser | null,
) {
  // ---------- 演示/验证重置（judge only，恢复两份 draft 基线，保证脚本可重复执行） ----------
  app.post('/api/feedback/admin/reset-demo', async (req, reply) => {
    const u = requireRole(req, reply, 'judge');
    if (!u) return;
    await resetFeedbackSeed();
    const rows = await query<PacketRow>(`${PACKET_SELECT} ORDER BY p.created_at DESC, p.id`);
    const packets = [];
    for (const p of rows) packets.push(packetJson(p, await loadClips(p.id), u));
    return { ok: true, packets };
  });

  // ---------- 评委：全部反馈包（含草稿与历史） ----------
  app.get('/api/feedback/packets', async (req, reply) => {
    const u = requireRole(req, reply, 'judge');
    if (!u) return;
    const rows = await query<PacketRow>(
      `${PACKET_SELECT} ORDER BY p.created_at DESC, p.id`,
    );
    const packets = [];
    for (const p of rows) {
      packets.push(packetJson(p, await loadClips(p.id), u));
    }
    return { packets };
  });

  // ---------- 演员：本人当前获准反馈（draft/superseded 一律不可见） ----------
  app.get('/api/feedback/my', async (req, reply) => {
    const u = requireRole(req, reply, 'actor');
    if (!u) return;
    const p = await one<PacketRow>(
      `${PACKET_SELECT} WHERE p.actor_id = $1 AND p.status = 'approved'
       ORDER BY p.approved_at DESC LIMIT 1`,
      [u.id],
    );
    if (!p) return { packet: null };
    // 本人可见：合规片段中的在架段、撤回段与被替换历史段（后两者无 mediaUrl，
    // 但文字说明与合法链接保留）；受控段永不下发本人。
    const clips = (await loadClips(p.id)).filter(
      (c) =>
        c.compliant &&
        (c.status === 'approved' || c.status === 'withdrawn' || c.status === 'replaced'),
    );
    return { packet: packetJson(p, clips, u) };
  });

  // ---------- 单包详情（评委任意；演员仅本人 approved 包的获准/留痕片段） ----------
  app.get('/api/feedback/packets/:id', async (req, reply) => {
    const u = requireUser(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const p = await loadPacket(id);
    if (!p) return reply.code(404).send({ error: '反馈包不存在' });
    const clips = await loadClips(id);
    if (u.role === 'actor') {
      if (p.actor_id !== u.id || p.status !== 'approved') {
        return reply.code(403).send({ error: '无权查看该反馈包' });
      }
      return {
        packet: packetJson(
          p,
          clips.filter(
            (c) =>
              c.compliant &&
              (c.status === 'approved' || c.status === 'withdrawn' || c.status === 'replaced'),
          ),
          u,
        ),
      };
    }
    return { packet: packetJson(p, clips, u) };
  });

  // ---------- 评委：确认批准（draft → approved，幂等） ----------
  app.post('/api/feedback/packets/:id/approve', async (req, reply) => {
    const u = requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const p = await loadPacket(id);
    if (!p) return reply.code(404).send({ error: '反馈包不存在' });
    if (p.status === 'draft') {
      await query(
        `UPDATE feedback_packets SET status='approved', approved_at=now() WHERE id=$1`,
        [id],
      );
    }
    const fresh = (await loadPacket(id))!;
    return { packet: packetJson(fresh, await loadClips(id), u) };
  });

  // ---------- 评委：单段撤回（文字说明保留，仅片段不可再取） ----------
  app.post('/api/feedback/clips/:id/withdraw', async (req, reply) => {
    const u = requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const c = await one<ClipRow>('SELECT * FROM feedback_clips WHERE id = $1', [id]);
    if (!c) return reply.code(404).send({ error: '片段不存在' });
    if (!c.compliant) return reply.code(403).send({ error: '受控片段不允许该操作' });
    if (c.status === 'approved') {
      await query(
        `UPDATE feedback_clips SET status='withdrawn', withdrawn_at=now() WHERE id=$1`,
        [id],
      );
    }
    const p = (await loadPacket(c.packet_id))!;
    return { packet: packetJson(p, await loadClips(p.id), u) };
  });

  // ---------- 评委：单段替换（旧段置 replaced，新段同包同序号立即获准） ----------
  app.post('/api/feedback/clips/:id/replace', async (req, reply) => {
    const u = requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { note?: string };
    const old = await one<ClipRow>('SELECT * FROM feedback_clips WHERE id = $1', [id]);
    if (!old) return reply.code(404).send({ error: '片段不存在' });
    if (!old.compliant) return reply.code(403).send({ error: '受控片段不允许该操作' });
    if (old.status !== 'approved' && old.status !== 'withdrawn') {
      return reply.code(409).send({ error: `片段当前状态 ${old.status}，不可替换` });
    }
    const p = await loadPacket(old.packet_id);
    if (!p) return reply.code(404).send({ error: '反馈包不存在' });

    // 替换池按演员隔离，文件不存在则拒绝（不会凭空造出可请求 URL）
    const poolRel = `feedback/pool/${p.actor_id}.webm`;
    const poolAbs = path.join(MEDIA_ROOT, poolRel);
    if (!fs.existsSync(poolAbs)) {
      return reply.code(409).send({ error: '替换素材尚未就位' });
    }
    const newId = `fc-repl-${crypto.randomUUID().slice(0, 8)}`;
    await query(
      `INSERT INTO feedback_clips
        (id, packet_id, title, clip_no, note, compliant, status, media_path,
         link_url, link_time_sec, source_submission_id)
       VALUES($1,$2,$3,$4,$5,TRUE,'approved',$6,$7,$8,$9)`,
      [
        newId, old.packet_id, old.title, old.clip_no,
        (body.note ?? old.note ?? '').slice(0, 2000),
        poolRel, old.link_url, old.link_time_sec, old.source_submission_id,
      ],
    );
    await query(
      `UPDATE feedback_clips SET status='replaced', replaced_by_clip_id=$2 WHERE id=$1`,
      [old.id, newId],
    );
    const freshPacket = (await loadPacket(p.id))!;
    const clips = await loadClips(p.id);
    return {
      packet: packetJson(freshPacket, clips, u),
      newClip: clipJson(clips.find((c) => c.id === newId)!, u),
    };
  });

  // ---------- 评委：整份重发（旧包 superseded，新包为草稿，复制当前仍获准片段与全部文字） ----------
  app.post('/api/feedback/packets/:id/resend', async (req, reply) => {
    const u = requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const old = await loadPacket(id);
    if (!old) return reply.code(404).send({ error: '反馈包不存在' });
    if (old.status === 'superseded') {
      return reply.code(409).send({ error: '该反馈包已被取代，不能再次重发' });
    }
    const oldClips = await loadClips(id);
    const newPacketId = `pkt-${crypto.randomUUID().slice(0, 8)}`;
    await query(
      `INSERT INTO feedback_packets(id, actor_id, created_by, status, note, replaces_packet_id)
       VALUES($1,$2,$3,'draft',$4,$5)`,
      [newPacketId, old.actor_id, u.id, old.note, old.id],
    );
    // 重发范围：仅当前仍获准的合规片段；受控/撤回/已替换段不带入
    const visible = oldClips.filter((c) => c.compliant && c.status === 'approved');
    for (const c of visible) {
      await query(
        `INSERT INTO feedback_clips
          (id, packet_id, title, clip_no, note, compliant, status, media_path,
           link_url, link_time_sec, source_submission_id)
         VALUES($1,$2,$3,$4,$5,TRUE,'approved',$6,$7,$8,$9)`,
        [
          `fc-re-${crypto.randomUUID().slice(0, 8)}`, newPacketId, c.title, c.clip_no,
          c.note, c.media_path, c.link_url, c.link_time_sec, c.source_submission_id,
        ],
      );
    }
    await query(`UPDATE feedback_packets SET status='superseded' WHERE id=$1`, [id]);
    const fresh = (await loadPacket(newPacketId))!;
    return { packet: packetJson(fresh, await loadClips(newPacketId), u) };
  });

  // ---------- 片段媒体：统一鉴权出口 ----------
  app.get('/api/feedback/clips/:id/media', async (req, reply) => {
    const u = requireUser(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const c = await one<ClipRow>('SELECT * FROM feedback_clips WHERE id = $1', [id]);
    if (!c || !c.compliant || !c.media_path) {
      return reply.code(404).send({ error: '片段不存在' });
    }
    const p = await loadPacket(c.packet_id);
    if (!p) return reply.code(404).send({ error: '反馈包不存在' });

    if (u.role === 'actor') {
      if (p.actor_id !== u.id || p.status !== 'approved') {
        return reply.code(403).send({ error: '无权查看该片段' });
      }
    }
    if (c.status === 'withdrawn') {
      return reply.code(410).send({ error: '该片段已撤回' });
    }
    if (c.status !== 'approved') {
      return reply.code(403).send({ error: '片段当前不可用' });
    }
    const abs = path.join(MEDIA_ROOT, c.media_path);
    if (!fs.existsSync(abs)) return reply.code(404).send({ error: '媒体文件缺失' });
    return sendMediaFile(reply, abs);
  });

  // ---------- 站内时点链接的播放授权（/play/:submissionId 页面取流前校验） ----------
  app.get('/api/feedback/play-info/:submissionId', async (req, reply) => {
    const u = requireUser(req, reply);
    if (!u) return;
    const { submissionId } = req.params as { submissionId: string };
    const sub = await one<{ id: string; hls_path: string | null; duration_sec: number | null }>(
      'SELECT id, hls_path, duration_sec FROM submissions WHERE id = $1',
      [submissionId],
    );
    if (!sub || !sub.hls_path) return reply.code(404).send({ error: '原片不存在' });
    if (u.role === 'actor') {
      // 撤回/替换只关闭片段媒体，合法站内链接仍可用：历史合规段的链接继续授权
      const grant = await one(
        `SELECT 1
         FROM feedback_clips c JOIN feedback_packets p ON p.id = c.packet_id
         WHERE p.actor_id = $1 AND p.status = 'approved'
           AND c.status IN ('approved','withdrawn','replaced') AND c.compliant = TRUE
           AND c.source_submission_id = $2
         LIMIT 1`,
        [u.id, submissionId],
      );
      if (!grant) return reply.code(403).send({ error: '该站内链接不在你的获准反馈范围内' });
    }
    const t = Number((req.query as { t?: string }).t);
    return {
      submissionId,
      hlsUrl: `/media/${sub.hls_path}`,
      durationSec: sub.duration_sec,
      timeSec: Number.isFinite(t) ? t : 0,
    };
  });
}
