import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { checkPassword, getSessionUser, issueToken, type SessionUser } from './auth.js';
import { one, query } from './db.js';
import { MEDIA_ROOT, processSubmission } from './media.js';
import { registerFeedbackRoutes } from './feedbackRoutes.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

const ANON = '匿名评委';

function submissionJson(s: any) {
  return {
    id: s.id,
    roleKey: s.role_key,
    roleName: s.role_name,
    version: s.version,
    status: s.status,
    durationSec: s.duration_sec,
    originalBytes: s.original_bytes ? Number(s.original_bytes) : null,
    createdAt: s.created_at,
    actor: { username: s.actor_username, displayName: s.actor_name },
    commentCount: s.comment_count !== undefined ? Number(s.comment_count) : undefined,
    hlsUrl: s.hls_path ? `/media/${s.hls_path}` : null,
    originalUrl: s.original_path ? `/media/${s.original_path}` : null,
    sprites: s.sprites
      ? { ...s.sprites, urlPattern: `/media/${s.sprites.urlPattern}` }
      : null,
  };
}

const SUB_SELECT = `
  SELECT s.*, r.name AS role_name, u.username AS actor_username, u.display_name AS actor_name,
    (SELECT COUNT(*) FROM comments c WHERE c.submission_id = s.id) AS comment_count
  FROM submissions s
  JOIN roles r ON r.key = s.role_key
  JOIN users u ON u.id = s.actor_id
`;

function commentJson(c: any, viewer: SessionUser) {
  const isJudge = viewer.role === 'judge';
  return {
    id: c.id,
    submissionId: c.submission_id,
    timeSec: c.time_sec,
    frameTimeSec: c.frame_time_sec,
    text: c.text,
    frameUrl: `/media/${c.frame_image_path}`,
    createdAt: c.created_at,
    judge: isJudge ? { username: c.judge_username, displayName: c.judge_name } : { displayName: ANON },
  };
}

export function registerRoutes(app: FastifyInstance) {
  const requireUser = (req: FastifyRequest, reply: FastifyReply): SessionUser | null => {
    if (!req.user) {
      reply.code(401).send({ error: '未登录' });
      return null;
    }
    return req.user;
  };
  const requireRole = (req: FastifyRequest, reply: FastifyReply, role: 'actor' | 'judge') => {
    const u = requireUser(req, reply);
    if (!u) return null;
    if (u.role !== role) {
      reply.code(403).send({ error: '权限不足' });
      return null;
    }
    return u;
  };

  registerFeedbackRoutes(app, requireUser, requireRole);

  // ---------- 认证 ----------
  app.post('/api/auth/login', async (req, reply) => {
    const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
    if (!username || !password) return reply.code(400).send({ error: '缺少用户名或密码' });
    const u = await one<any>('SELECT * FROM users WHERE username = $1', [username]);
    if (!u || !checkPassword(password, u.password_hash)) {
      return reply.code(401).send({ error: '用户名或密码错误' });
    }
    reply.setCookie('arp_token', issueToken(u.id), {
      path: '/', httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 3600,
    });
    return { user: { id: u.id, username: u.username, role: u.role, displayName: u.display_name } };
  });

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.clearCookie('arp_token', { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => ({ user: req.user }));

  // ---------- 角色 ----------
  app.get('/api/roles', async () => {
    const rows = await query('SELECT key, name, description, prompts FROM roles ORDER BY key');
    return { roles: rows };
  });

  // ---------- 提交 ----------
  app.get('/api/submissions', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    const { roleKey } = req.query as { roleKey?: string };
    const params: any[] = [];
    let where = '';
    if (u.role === 'actor') {
      params.push(u.id);
      where = 'WHERE s.actor_id = $1';
    } else {
      where = "WHERE s.status = 'ready'";
    }
    if (roleKey) {
      params.push(roleKey);
      where += ` AND s.role_key = $${params.length}`;
    }
    const rows = await query(`${SUB_SELECT} ${where} ORDER BY s.role_key, s.actor_id, s.version DESC`, params);
    return { submissions: rows.map(submissionJson) };
  });

  app.get('/api/submissions/:id', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>(`${SUB_SELECT} WHERE s.id = $1`, [id]);
    if (!s) return reply.code(404).send({ error: '提交不存在' });
    if (u.role === 'actor' && s.actor_id !== u.id) {
      return reply.code(403).send({ error: '只能查看自己的提交' });
    }
    return { submission: submissionJson(s) };
  });

  app.post('/api/submissions', async (req, reply) => {
    const u = await requireRole(req, reply, 'actor');
    if (!u) return;
    let roleKey = '';
    let fileSaved: { path: string; filename: string } | null = null;
    const id = `sub-${crypto.randomUUID()}`;
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const dest = path.join(MEDIA_ROOT, 'originals', `${id}.mp4`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        await pipeline(part.file, fs.createWriteStream(dest));
        fileSaved = { path: dest, filename: part.filename || 'upload.mp4' };
      } else if (part.fieldname === 'roleKey') {
        roleKey = String(part.value);
      }
    }
    const role = await one('SELECT key FROM roles WHERE key = $1', [roleKey]);
    if (!role) return reply.code(400).send({ error: '角色不存在' });
    if (!fileSaved) return reply.code(400).send({ error: '缺少视频文件' });

    const row = await one<any>(
      `INSERT INTO submissions(id, actor_id, role_key, version, status, original_path, original_bytes)
       VALUES($1,$2,$3,
         COALESCE((SELECT MAX(version)+1 FROM submissions WHERE actor_id=$2 AND role_key=$3),1),
         'processing', $4, $5)
       RETURNING *`,
      [id, u.id, roleKey, `originals/${id}.mp4`, fs.statSync(fileSaved.path).size],
    );
    // 异步转码；失败置 failed
    void processSubmission(id, fileSaved.path)
      .then(async ({ durationSec, hlsPath, sprites }) => {
        await query(
          `UPDATE submissions SET status='ready', duration_sec=$2, hls_path=$3, sprites=$4 WHERE id=$1`,
          [id, durationSec, hlsPath, JSON.stringify(sprites)],
        );
      })
      .catch(async (err) => {
        console.error(`[media] 处理失败 ${id}:`, err);
        await query(`UPDATE submissions SET status='failed' WHERE id=$1`, [id]);
      });
    const full = await one<any>(`${SUB_SELECT} WHERE s.id = $1`, [id]);
    return reply.code(202).send({ submission: submissionJson(full) });
  });

  app.post('/api/submissions/:id/withdraw', async (req, reply) => {
    const u = await requireRole(req, reply, 'actor');
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT * FROM submissions WHERE id = $1', [id]);
    if (!s) return reply.code(404).send({ error: '提交不存在' });
    if (s.actor_id !== u.id) return reply.code(403).send({ error: '只能撤回自己的提交' });
    if (s.status === 'withdrawn') return { submission: submissionJson(await one(`${SUB_SELECT} WHERE s.id=$1`, [id])) };
    await query(`UPDATE submissions SET status='withdrawn' WHERE id=$1`, [id]);
    return { submission: submissionJson(await one(`${SUB_SELECT} WHERE s.id=$1`, [id])) };
  });

  // ---------- 评语 ----------
  app.get('/api/submissions/:id/comments', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT actor_id FROM submissions WHERE id = $1', [id]);
    if (!s) return reply.code(404).send({ error: '提交不存在' });
    if (u.role === 'actor' && s.actor_id !== u.id) {
      return reply.code(403).send({ error: '只能查看自己提交的评语' });
    }
    const rows = await query(
      `SELECT c.*, ju.username AS judge_username, ju.display_name AS judge_name
       FROM comments c JOIN users ju ON ju.id = c.judge_id
       WHERE c.submission_id = $1 ORDER BY c.time_sec`,
      [id],
    );
    return { comments: rows.map((c) => commentJson(c, u)) };
  });

  app.post('/api/submissions/:id/comments', async (req, reply) => {
    const u = await requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT id, status FROM submissions WHERE id = $1', [id]);
    if (!s) return reply.code(404).send({ error: '提交不存在' });

    let timeSec = NaN;
    let frameTimeSec: number | null = null;
    let text = '';
    let frameBuf: Buffer | null = null;
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const chunks: Buffer[] = [];
        for await (const chunk of part.file) chunks.push(chunk as Buffer);
        frameBuf = Buffer.concat(chunks);
      } else if (part.fieldname === 'timeSec') {
        timeSec = Number(part.value);
      } else if (part.fieldname === 'frameTimeSec') {
        const v = Number(part.value);
        frameTimeSec = Number.isFinite(v) ? v : null;
      } else if (part.fieldname === 'text') {
        text = String(part.value).slice(0, 4000);
      }
    }
    if (!Number.isFinite(timeSec) || timeSec < 0) return reply.code(400).send({ error: '缺少有效时点' });
    if (!text.trim()) return reply.code(400).send({ error: '评语内容为空' });
    if (!frameBuf || frameBuf.length < 100) {
      return reply.code(400).send({ error: '缺少画面截图：评语必须绑定真实看到的画面' });
    }

    const cid = `cmt-${crypto.randomUUID()}`;
    const frameRel = `frames/${cid}.jpg`;
    fs.mkdirSync(path.join(MEDIA_ROOT, 'frames'), { recursive: true });
    fs.writeFileSync(path.join(MEDIA_ROOT, frameRel), frameBuf);
    await query(
      `INSERT INTO comments(id, submission_id, judge_id, time_sec, frame_time_sec, text, frame_image_path)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [cid, id, u.id, timeSec, frameTimeSec, text.trim(), frameRel],
    );
    const c = await one<any>(
      `SELECT c.*, ju.username AS judge_username, ju.display_name AS judge_name
       FROM comments c JOIN users ju ON ju.id = c.judge_id WHERE c.id = $1`,
      [cid],
    );
    return reply.code(201).send({ comment: commentJson(c, u) });
  });

  app.get('/api/comments/:id', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const c = await one<any>(
      `SELECT c.*, ju.username AS judge_username, ju.display_name AS judge_name
       FROM comments c JOIN users ju ON ju.id = c.judge_id WHERE c.id = $1`,
      [id],
    );
    if (!c) return reply.code(404).send({ error: '评语不存在' });
    const s = await one<any>(`${SUB_SELECT} WHERE s.id = $1`, [c.submission_id]);
    if (!s) return reply.code(404).send({ error: '关联提交不存在' });
    if (u.role === 'actor' && s.actor_id !== u.id) {
      return reply.code(403).send({ error: '只能查看自己提交的评语' });
    }
    const role = await one<any>('SELECT key, name, description, prompts FROM roles WHERE key = $1', [s.role_key]);
    return {
      comment: commentJson(c, u),
      submission: submissionJson(s),
      role,
      reviewUrl: `/review/${s.id}?t=${c.time_sec}`,
    };
  });

  // 评委查看自己发过的全部评语
  app.get('/api/my/comments', async (req, reply) => {
    const u = await requireRole(req, reply, 'judge');
    if (!u) return;
    const rows = await query(
      `SELECT c.*, ju.username AS judge_username, ju.display_name AS judge_name,
              s.role_key, r.name AS role_name, s.version, au.display_name AS actor_name
       FROM comments c
       JOIN users ju ON ju.id = c.judge_id
       JOIN submissions s ON s.id = c.submission_id
       JOIN roles r ON r.key = s.role_key
       JOIN users au ON au.id = s.actor_id
       WHERE c.judge_id = $1 ORDER BY c.created_at DESC`,
      [u.id],
    );
    return {
      comments: rows.map((c) => ({
        ...commentJson(c, u),
        roleName: c.role_name, version: c.version, actorName: c.actor_name,
      })),
    };
  });

  // ---------- 复试邀请 ----------
  app.post('/api/submissions/:id/invitations', async (req, reply) => {
    const u = await requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const { message } = (req.body ?? {}) as { message?: string };
    const s = await one<any>('SELECT id, actor_id, role_key FROM submissions WHERE id = $1', [id]);
    if (!s) return reply.code(404).send({ error: '提交不存在' });
    const iid = `inv-${crypto.randomUUID()}`;
    await query(
      `INSERT INTO invitations(id, submission_id, actor_id, judge_id, role_key, message)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [iid, id, s.actor_id, u.id, s.role_key, (message ?? '').slice(0, 2000)],
    );
    return reply.code(201).send({ invitation: { id: iid } });
  });

  app.get('/api/invitations', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    if (u.role === 'actor') {
      const rows = await query(
        `SELECT i.id, i.message, i.created_at, r.name AS role_name, s.version
         FROM invitations i
         JOIN roles r ON r.key = i.role_key
         JOIN submissions s ON s.id = i.submission_id
         WHERE i.actor_id = $1 ORDER BY i.created_at DESC`,
        [u.id],
      );
      // 评委身份对演员匿名
      return { invitations: rows.map((r) => ({ ...r, judge: { displayName: ANON } })) };
    }
    const rows = await query(
      `SELECT i.id, i.message, i.created_at, r.name AS role_name, s.version,
              au.display_name AS actor_name
       FROM invitations i
       JOIN roles r ON r.key = i.role_key
       JOIN submissions s ON s.id = i.submission_id
       JOIN users au ON au.id = i.actor_id
       WHERE i.judge_id = $1 ORDER BY i.created_at DESC`,
      [u.id],
    );
    return { invitations: rows };
  });
}
