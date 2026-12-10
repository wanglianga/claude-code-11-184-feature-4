/**
 * 帧码条规范（与 media-gen/generate_samples.py 一致）：
 * 每帧右下角烧录 26 个 48x48 色块 = 2 位校验位 [1,0] + 24 位帧号（MSB 在前）。
 * 浏览器把 <video> 当前画面 drawImage 到 1920x1080 画布后逐块采样解码，
 * 得到"真正显示在屏幕上"的帧号/时点 —— 评语以此为准。
 */
export const FRAMECODE = {
  x: 648,
  y: 996,
  block: 48,
  count: 26,
  guard: [1, 0] as const,
  dataBits: 24,
  fps: 30,
  width: 1920,
  height: 1080,
};

/** 从 1920x1080 画布上下文解码当前帧号对应的时点（秒）；无法解码返回 null。 */
export function decodeFrameTime(ctx: CanvasRenderingContext2D): number | null {
  const bits: number[] = [];
  for (let i = 0; i < FRAMECODE.count; i++) {
    const { data } = ctx.getImageData(
      FRAMECODE.x + i * FRAMECODE.block + 20,
      FRAMECODE.y + 20,
      8,
      8,
    );
    let sum = 0;
    const px = data.length / 4;
    for (let j = 0; j < data.length; j += 4) {
      sum += (data[j] + data[j + 1] + data[j + 2]) / 3;
    }
    bits.push(sum / px > 128 ? 1 : 0);
  }
  if (bits[0] !== FRAMECODE.guard[0] || bits[1] !== FRAMECODE.guard[1]) return null;
  let frame = 0;
  for (let i = 2; i < bits.length; i++) frame = frame * 2 + bits[i];
  return frame / FRAMECODE.fps;
}

/** 截取 video 当前实际显示帧到 1920x1080 画布，返回画布与解码时点。 */
export function captureVideoFrame(video: HTMLVideoElement): {
  canvas: HTMLCanvasElement;
  decodedSec: number | null;
} {
  const canvas = document.createElement('canvas');
  canvas.width = FRAMECODE.width;
  canvas.height = FRAMECODE.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(video, 0, 0, FRAMECODE.width, FRAMECODE.height);
  return { canvas, decodedSec: decodeFrameTime(ctx) };
}

export function formatTime(sec: number): string {
  const s = Math.max(0, sec);
  const mm = Math.floor(s / 60);
  const rest = s - mm * 60;
  return `${String(mm).padStart(2, '0')}:${rest.toFixed(3).padStart(6, '0')}`;
}
