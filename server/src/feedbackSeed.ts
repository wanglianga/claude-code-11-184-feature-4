import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from './auth.js';
import { one, query } from './db.js';
import { MEDIA_ROOT } from './media.js';

/**
 * 反馈功能种子（幂等）：
 * - 两名**同名**演员林知秋（actor3 / actor4，不同 user id）；
 * - 每人一份草稿反馈包，各含两条**同名**片段「动作片段」：
 *   1 号合规（有站内时点链接 + 受控媒体文件），2 号受控不合规（无文件、无链接，仅内部记录）。
 * 包以 draft 落地，完整「组内预览 → 确认 → 本人查看 → 撤回」流程由使用方/验证脚本驱动。
 */
const TITLE = '动作片段';

const ACTORS = [
  { id: 'u-actor3', username: 'actor3', password: 'actor3', name: '林知秋' },
  { id: 'u-actor4', username: 'actor4', password: 'actor4', name: '林知秋' },
];

const PACKET_NOTE =
  '选角组反馈：身段与节奏整体符合角色设定，入戏速度可对照提示词再收紧半拍；' +
  '以下片段为内部记录中获准与你本人相关的部分，请结合站内时点链接回看原片。';

interface SeedClip {
  id: string;
  no: number;
  compliant: boolean;
  status: 'approved' | 'controlled';
  mediaPath: string | null;
  linkUrl: string | null;
  linkTime: number | null;
  sourceId: string | null;
  note: string;
}

async function findSubmission(id: string): Promise<string | null> {
  const row = await one<{ id: string }>('SELECT id FROM submissions WHERE id = $1', [id]);
  return row?.id ?? null;
}

function mediaExists(rel: string | null): boolean {
  if (!rel) return false;
  return fs.existsSync(path.join(MEDIA_ROOT, rel));
}

async function seedActor(actorId: string, packetId: string, clips: SeedClip[]) {
  const packet = await one<{ id: string }>(
    'SELECT id FROM feedback_packets WHERE actor_id = $1 ORDER BY created_at LIMIT 1',
    [actorId],
  );
  if (packet) return false;

  await query(
    `INSERT INTO feedback_packets(id, actor_id, created_by, status, note)
     VALUES($1,$2,'u-judge1','draft',$3)`,
    [packetId, actorId, PACKET_NOTE],
  );
  for (const c of clips) {
    await query(
      `INSERT INTO feedback_clips
        (id, packet_id, title, clip_no, note, compliant, status, media_path,
         link_url, link_time_sec, source_submission_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        c.id, packetId, TITLE, c.no, c.note, c.compliant, c.status,
        c.mediaPath, c.linkUrl, c.linkTime, c.sourceId,
      ],
    );
  }
  return true;
}

export async function seedFeedback() {
  for (const a of ACTORS) {
    await query(
      `INSERT INTO users(id, username, password_hash, role, display_name) VALUES($1,$2,$3,'actor',$4)
       ON CONFLICT (id) DO NOTHING`,
      [a.id, a.username, hashPassword(a.password), a.name],
    );
  }

  const srcA3 = await findSubmission('sub-xiake-a1-v1');
  const srcA4 = await findSubmission('sub-xiake-a2-v1');

  const createdA3 = await seedActor('u-actor3', 'pkt-a3-1', [
    {
      id: 'fc-a3-1', no: 1, compliant: true, status: 'approved',
      mediaPath: mediaExists('feedback/fc-a3-1.webm') ? 'feedback/fc-a3-1.webm' : null,
      linkUrl: srcA3 ? '/play/sub-xiake-a1-v1?t=250.5' : null,
      linkTime: 250.5, sourceId: srcA3,
      note: '内部记录：04:10.500 饮酒入喉前后动作衔接自然，眼神有戏，获准反馈本人。',
    },
    {
      id: 'fc-a3-2', no: 2, compliant: false, status: 'controlled',
      mediaPath: null, linkUrl: null, linkTime: null, sourceId: null,
      note: '内部记录：该素材含受控不合规内容，仅限组内留档，不生成媒体、不下发本人。',
    },
  ]);

  const createdA4 = await seedActor('u-actor4', 'pkt-a4-1', [
    {
      id: 'fc-a4-1', no: 1, compliant: true, status: 'approved',
      mediaPath: mediaExists('feedback/fc-a4-1.webm') ? 'feedback/fc-a4-1.webm' : null,
      linkUrl: srcA4 ? '/play/sub-xiake-a2-v1?t=118.9' : null,
      linkTime: 118.9, sourceId: srcA4,
      note: '内部记录：01:58.900 云剑回旋身段利落，动作与提示词对应准确，获准反馈本人。',
    },
    {
      id: 'fc-a4-2', no: 2, compliant: false, status: 'controlled',
      mediaPath: null, linkUrl: null, linkTime: null, sourceId: null,
      note: '内部记录：该素材含受控不合规内容，仅限组内留档，不生成媒体、不下发本人。',
    },
  ]);

  if (createdA3 || createdA4) {
    console.log(
      `[seed] 反馈种子：演员反馈包 ${[createdA3 && 'pkt-a3-1', createdA4 && 'pkt-a4-1']
        .filter(Boolean)
        .join('、')}（draft，待选角组确认）`,
    );
  }
}

/**
 * 演示/验证用重置：清掉两名示例演员的全部反馈包与片段，恢复为两份 draft 基线。
 * 仅由选角组（judge 角色）经 API 调用，隔离环境使用，非生产能力。
 */
export async function resetFeedbackSeed() {
  for (const actorId of ACTORS.map((a) => a.id)) {
    const packets = await query<{ id: string }>(
      'SELECT id FROM feedback_packets WHERE actor_id = $1',
      [actorId],
    );
    for (const p of packets) {
      await query('DELETE FROM feedback_clips WHERE packet_id = $1', [p.id]);
    }
    await query('DELETE FROM feedback_packets WHERE actor_id = $1', [actorId]);
  }
  await seedFeedback();
}
