import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { REPO_ROOT } from './paths.js';

const run = promisify(execFile);

export const MEDIA_ROOT = process.env.MEDIA_ROOT || path.join(REPO_ROOT, 'media');

/** 解析 ffmpeg 可执行文件：环境变量 > PATH > imageio-ffmpeg 自带二进制 */
export function ffmpegBin(): string {
  if (process.env.FFMPEG_BIN) return process.env.FFMPEG_BIN;
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return 'ffmpeg';
  } catch {
    /* not on PATH */
  }
  const bundled = path.join(
    REPO_ROOT,
    '.venv/lib/python3.12/site-packages/imageio_ffmpeg/binaries/ffmpeg-linux-x86_64-v9.0.2',
  );
  if (fs.existsSync(bundled)) return bundled;
  return 'ffmpeg';
}

export async function probeDuration(file: string): Promise<number> {
  try {
    const { stderr } = await run(ffmpegBin(), ['-hide_banner', '-i', file], {
      maxBuffer: 1024 * 1024,
    }).catch((e) => e);
    const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(String(stderr));
    if (m) return +m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]);
  } catch {
    /* fall through */
  }
  return 0;
}

/**
 * 上传片源处理管线：转码为 2s 关键帧对齐的 VP9/fMP4-HLS + 2fps 雪碧预览图。
 * 选 VP9 是因为开源 Chromium（无 H.264 授权）也能用 MSE 解码。
 * 原始上传文件保留在 originals/ 作为"原片"。
 */
export async function processSubmission(
  submissionId: string,
  originalPath: string,
): Promise<{ durationSec: number; hlsPath: string; sprites: object }> {
  const ff = ffmpegBin();
  const durationSec = await probeDuration(originalPath);
  const hlsDir = path.join(MEDIA_ROOT, 'hls', submissionId);
  const spriteDir = path.join(MEDIA_ROOT, 'sprites', submissionId);
  fs.mkdirSync(hlsDir, { recursive: true });
  fs.mkdirSync(spriteDir, { recursive: true });

  await run(ff, [
    '-y', '-loglevel', 'error', '-i', originalPath,
    '-an', '-c:v', 'libvpx-vp9', '-row-mt', '1',
    '-cpu-used', '5', '-deadline', 'realtime',
    '-b:v', '1700k', '-minrate', '1700k', '-maxrate', '1700k', '-bufsize', '1200k',
    '-g', '60', '-keyint_min', '60', '-auto-alt-ref', '0', '-pix_fmt', 'yuv420p',
    '-hls_time', '2', '-hls_segment_type', 'fmp4', '-hls_playlist_type', 'vod',
    '-hls_segment_filename', path.join(hlsDir, 'seg_%04d.m4s'),
    path.join(hlsDir, 'index.m3u8'),
  ], { maxBuffer: 4 * 1024 * 1024 });

  await run(ff, [
    '-y', '-loglevel', 'error', '-i', originalPath,
    '-vf', 'fps=2,scale=160:90,tile=10x6:nb_frames=60:margin=0:padding=0',
    '-q:v', '4', path.join(spriteDir, 'sheet_%03d.jpg'),
  ], { maxBuffer: 4 * 1024 * 1024 });

  const sheets = fs.readdirSync(spriteDir).filter((f) => f.startsWith('sheet_')).length;
  const sprites = {
    interval: 0.5, cols: 10, rows: 6, perSheet: 60, w: 160, h: 90,
    sheets, urlPattern: `sprites/${submissionId}/sheet_%03d.jpg`,
  };
  return { durationSec, hlsPath: `hls/${submissionId}/index.m3u8`, sprites };
}
