import pg from 'pg';

const { Pool } = pg;

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL || 'postgres://ccdev:ccdev@127.0.0.1:5432/ccdev',
  max: 8,
});

export async function query<T = any>(text: string, params?: any[]): Promise<T[]> {
  const res = await pool.query(text, params);
  return res.rows as T[];
}

export async function one<T = any>(text: string, params?: any[]): Promise<T | null> {
  const rows = await query<T>(text, params);
  return rows[0] ?? null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('actor','judge')),
  display_name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS roles (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  prompts JSONB NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES users(id),
  role_key TEXT NOT NULL REFERENCES roles(key),
  version INT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing','ready','withdrawn','failed')),
  duration_sec REAL,
  original_path TEXT,
  hls_path TEXT,
  sprites JSONB,
  original_bytes BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(actor_id, role_key, version)
);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES submissions(id),
  judge_id TEXT NOT NULL REFERENCES users(id),
  time_sec REAL NOT NULL,
  frame_time_sec REAL,
  text TEXT NOT NULL,
  frame_image_path TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES submissions(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  judge_id TEXT NOT NULL REFERENCES users(id),
  role_key TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 选角组反馈包：整份文字说明 + 两个动作片段；draft 组内预览，approved 对本人可见，
-- superseded 表示已被整份重发取代（历史保留，本人任何访问都取不到旧包）。
CREATE TABLE IF NOT EXISTS feedback_packets (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES users(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('draft','approved','superseded')),
  note TEXT NOT NULL DEFAULT '',
  replaces_packet_id TEXT REFERENCES feedback_packets(id),
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 反馈片段：同名两条；compliant=false 为受控不合规内容（仅内部记录，永不下发 URL、
-- 不提供播放）。approved 可见；withdrawn 撤回；replaced 被单段替换（由 replaced_by 指向新段）。
CREATE TABLE IF NOT EXISTS feedback_clips (
  id TEXT PRIMARY KEY,
  packet_id TEXT NOT NULL REFERENCES feedback_packets(id),
  title TEXT NOT NULL,
  clip_no INT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  compliant BOOLEAN NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('approved','withdrawn','replaced','controlled')),
  media_path TEXT,
  link_url TEXT,
  link_time_sec REAL,
  source_submission_id TEXT REFERENCES submissions(id),
  replaced_by_clip_id TEXT REFERENCES feedback_clips(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  withdrawn_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_feedback_packets_actor ON feedback_packets(actor_id, status);
CREATE INDEX IF NOT EXISTS idx_feedback_clips_packet ON feedback_clips(packet_id);
`;

export async function migrate() {
  // 容器编排下数据库可能尚未就绪，重试等待
  let lastErr: unknown;
  for (let i = 0; i < 30; i++) {
    try {
      await pool.query(SCHEMA);
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw lastErr;
}
