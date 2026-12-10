import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 仓库根目录：本文件编译前在 server/src、编译后在 server/dist，
 * 向上两级均为仓库根，与 process.cwd() 无关（npm start 可从任意目录启动）。
 */
export const REPO_ROOT = path.resolve(
  fileURLToPath(new URL('.', import.meta.url)),
  '..',
  '..',
);
