import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from './auth.js';
import { query } from './db.js';
import { MEDIA_ROOT } from './media.js';
import { REPO_ROOT } from './paths.js';

const ROLE_DESCRIPTIONS: Record<string, { name: string; description: string }> = {
  xiake: {
    name: '侠客沈青',
    description:
      '男，二十八岁，游走江湖的剑客。外冷内热，剑法凌厉而克制。试镜重点：身段利落、' +
      '动静转换干净；提示词出现后须在一拍内入戏，饮酒一段（04:10 前后）要求眼神有戏，' +
      '动作与提示词严格对应，评委将按帧核对。',
  },
  laozhe: {
    name: '老者周翁',
    description:
      '男，七十岁，退隐的老镖头。步履迟缓但目光如炬。试镜重点：节奏沉稳、细节真实，' +
      '咳嗽与拄杖的层次要分明，动作与提示词严格对应。',
  },
};

/** 幂等种子：用户、角色、样片提交各自独立判断，缺什么补什么。 */
export async function seed() {
  const users = [
    { id: 'u-actor1', username: 'actor1', password: 'actor1', role: 'actor', name: '沈一舟' },
    { id: 'u-actor2', username: 'actor2', password: 'actor2', role: 'actor', name: '陆千寻' },
    { id: 'u-judge1', username: 'judge1', password: 'judge1', role: 'judge', name: '评委·周' },
    { id: 'u-judge2', username: 'judge2', password: 'judge2', role: 'judge', name: '评委·吴' },
  ];
  for (const u of users) {
    await query(
      `INSERT INTO users(id, username, password_hash, role, display_name) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO NOTHING`,
      [u.id, u.username, hashPassword(u.password), u.role, u.name],
    );
  }

  const promptsPath = path.join(REPO_ROOT, 'media-gen', 'prompts.json');
  const prompts = JSON.parse(fs.readFileSync(promptsPath, 'utf8')) as Record<
    string,
    { roleName: string; prompts: [number, string][] }
  >;
  for (const [key, info] of Object.entries(ROLE_DESCRIPTIONS)) {
    await query(
      `INSERT INTO roles(key, name, description, prompts) VALUES($1,$2,$3,$4)
       ON CONFLICT (key) DO NOTHING`,
      [key, info.name, info.description, JSON.stringify(prompts[key]?.prompts ?? [])],
    );
  }

  const manifestPath = path.join(MEDIA_ROOT, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.warn('[seed] media/manifest.json 不存在，跳过样片提交登记（请先运行 npm run gen:samples）');
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const actorIdByKey: Record<string, string> = { actor1: 'u-actor1', actor2: 'u-actor2' };
  for (const v of manifest.videos) {
    await query(
      `INSERT INTO submissions(id, actor_id, role_key, version, status, duration_sec,
        original_path, hls_path, sprites, original_bytes)
       VALUES($1,$2,$3,$4,'ready',$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO NOTHING`,
      [
        v.id,
        actorIdByKey[v.actorKey],
        v.roleKey,
        v.version,
        v.durationSec,
        v.original,
        v.hls,
        JSON.stringify(v.sprites),
        v.originalBytes,
      ],
    );
  }
  console.log(`[seed] 写入 ${manifest.videos.length} 份样片提交`);
}
