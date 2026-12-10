#!/usr/bin/env python3
"""生成三份 1920x1080 / 30fps / 8 分钟试镜样片（原始媒体各 ≥70MiB）。

每帧画面烧录：角色、版次、时点（mm:ss.mmm + 帧号）、当前提示词（动作）、
以及右下角 26 位机器可读帧码条（2 位校验位 [1,0] + 24 位帧号，MSB 在前），
供浏览器端逐帧核对"真正看到的画面"。提示词脚本含相距 <1 秒的不同动作
（250.0s 举杯邀月 / 250.5s 饮酒入喉 / 251.0s 掷杯于地）。

同时产出：HLS(2s TS 分片) + 雪碧预览图(2fps, 10x6) + 一份 12s 的 v2 上传测试片。
产物写入 media/，元数据写入 media/manifest.json 供后端 seed 使用。
"""
import json
import math
import os
import subprocess
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
MEDIA = ROOT / "media"
FONT_PATH = os.environ.get("FONT_PATH", "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc")

W, H, FPS = 1920, 1080, 30
# VP9：任意 Chromium（含无 H.264 授权的开源构建）都能用 MSE 解码；
# CBR 1700k -> 480s ≈ 97MiB > 70MiB。realtime/cpu-used=5 在 2 核容器约 20fps。
BITRATE = "1700k"
MIN_BYTES = 70 * 1024 * 1024

# 帧码条几何（与 web/src/framecode.ts 保持一致）
FC_X, FC_Y, FC_B, FC_N = 648, 996, 48, 26
FC_GUARD = [1, 0]
FC_DATA_BITS = 24

PALETTE = [
    (235, 87, 87), (242, 153, 74), (247, 201, 72), (106, 176, 76),
    (29, 153, 142), (84, 109, 229), (139, 88, 214), (224, 86, 166),
]

PROMPTS = json.loads((ROOT / "media-gen" / "prompts.json").read_text("utf-8"))

VIDEOS = [
    {"id": "sub-xiake-a1-v1", "roleKey": "xiake", "actorKey": "actor1",
     "actorLabel": "演员·沈一舟", "version": 1, "hue": (26, 44, 74), "seed": 11},
    {"id": "sub-xiake-a2-v1", "roleKey": "xiake", "actorKey": "actor2",
     "actorLabel": "演员·陆千寻", "version": 1, "hue": (64, 30, 30), "seed": 23},
    {"id": "sub-laozhe-a1-v1", "roleKey": "laozhe", "actorKey": "actor1",
     "actorLabel": "演员·沈一舟", "version": 1, "hue": (30, 52, 38), "seed": 37},
]
UPLOAD_CLIP = {"id": "xiake-a1-v2", "roleKey": "xiake", "actorKey": "actor1",
               "actorLabel": "演员·沈一舟", "version": 2, "hue": (34, 52, 86), "seed": 51,
               "duration": 12}

# 选角反馈片段：仅"合规、获准"的片段才生成媒体文件。
# fc-a3-2 / fc-a4-2 为受控不合规内容——这里刻意不出现任何文件，
# 从物理上保证后续没有 URL 可请求、没有动作可触发。
# pool/ 下为"单段替换/整份重发"备用片段（同样位于受控目录，仅后端鉴权后可取）。
FEEDBACK_CLIPS = [
    {"id": "fc-a3-1", "path": "feedback/fc-a3-1.webm",
     "sourceVideo": "sub-xiake-a1-v1", "startSec": 248.0, "duration": 8},
    {"id": "fc-a4-1", "path": "feedback/fc-a4-1.webm",
     "sourceVideo": "sub-xiake-a2-v1", "startSec": 116.0, "duration": 8},
    {"id": "pool/u-actor3", "path": "feedback/pool/u-actor3.webm",
     "sourceVideo": "sub-xiake-a1-v1", "startSec": 328.0, "duration": 8},
    {"id": "pool/u-actor4", "path": "feedback/pool/u-actor4.webm",
     "sourceVideo": "sub-xiake-a2-v1", "startSec": 248.0, "duration": 8},
]

_font_cache: dict = {}


def font(size: int) -> ImageFont.FreeTypeFont:
    if size not in _font_cache:
        _font_cache[size] = ImageFont.truetype(FONT_PATH, size)
    return _font_cache[size]


def text_mask(text: str, size: int):
    """渲染文本为 (mask[h,w] bool, w, h)。"""
    f = font(size)
    tmp = Image.new("L", (8, 8))
    d = ImageDraw.Draw(tmp)
    bbox = d.textbbox((0, 0), text, font=f)
    w, h = bbox[2] - bbox[0] + 8, bbox[3] - bbox[1] + 8
    img = Image.new("L", (w, h), 0)
    d = ImageDraw.Draw(img)
    d.text((-bbox[0] + 4, -bbox[1] + 4), text, font=f, fill=255)
    return np.asarray(img) > 110, w, h


def glyph_mask(ch: str, size: int):
    """渲染单个字符，统一行高保证基线对齐（避免 '.' 被裁到顶部）。"""
    f = font(size)
    ascent, descent = f.getmetrics()
    h = ascent + descent
    w = int(f.getlength(ch)) + 8
    img = Image.new("L", (w, h), 0)
    d = ImageDraw.Draw(img)
    d.text((4, 0), ch, font=f, fill=255)
    return np.asarray(img) > 110, w, h


class Renderer:
    def __init__(self, cfg: dict, duration: int):
        self.cfg = cfg
        self.duration = duration
        self.n_frames = duration * FPS
        self.script = PROMPTS[cfg["roleKey"]]["prompts"]
        self.role_name = PROMPTS[cfg["roleKey"]]["roleName"]
        self.rng = np.random.default_rng(cfg["seed"])
        self.buf = np.empty((H, W, 3), dtype=np.uint8)
        # 垂直渐变底（H,1,3）
        base = np.array(cfg["hue"], dtype=np.float32)
        ramp = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None]
        self.grad = (base[None, None, :] * (1.0 - ramp[:, :, None] * 0.55)).astype(np.float32)
        # 静态文字块
        self.static_blocks = []
        header = f"角色:{self.role_name}   版次:v{cfg['version']}   {cfg['actorLabel']}"
        self.static_blocks.append((40, 26, text_mask(header, 54), (232, 236, 244)))
        self.static_blocks.append((120, 214, text_mask("纹理区", 36), (150, 158, 170)))
        self.static_blocks.append((596, 1004, text_mask("TC", 34), (220, 224, 230)))
        note = f"样片·仅供评阅测试 · {cfg['id']}"
        self.static_blocks.append((24, 1006, text_mask(note, 32), (120, 128, 140)))
        # 大字号字符字形（统一行高，基线对齐）
        self.glyphs = {c: glyph_mask(c, 128) for c in "0123456789:.+TF帧 "}
        # 提示词横幅
        self.banners = {}
        for _, label in self.script:
            self.banners[label] = text_mask(f"提示词:{label}", 92)

    def action_at(self, t: float):
        idx = 0
        for i, (start, _) in enumerate(self.script):
            if t >= start - 1e-9:
                idx = i
        return idx, self.script[idx][1]

    def stamp(self, x: int, y: int, mask_info, color):
        mask, w, h = mask_info
        if x < 0 or y < 0 or x + w > W or y + h > H:
            return
        region = self.buf[y:y + h, x:x + w]
        region[mask] = color

    def render(self, n: int):
        t = n / FPS
        buf = self.buf
        # 背景渐变 + 缓慢亮度波动
        off = 14.0 * math.sin(2 * math.pi * t / 53.0 + self.cfg["seed"])
        g = np.clip(self.grad + off, 0, 255).astype(np.uint8)
        buf[:] = g
        # 纹理噪声区（提供真实熵；CBR 填充保证体积，无需大面积噪声）
        buf[260:516, 120:376] = self.rng.integers(74, 107, size=(256, 256, 3), dtype=np.uint8)
        buf[258:260, 118:378] = 150; buf[516:518, 118:378] = 150
        buf[258:518, 118:120] = 150; buf[258:518, 376:378] = 150
        # 动作相关运动圆（不同动作 -> 颜色/周期不同）
        aidx, label = self.action_at(t)
        for i in range(3):
            period = (7 + 3 * i) * (1.0 + 0.13 * aidx)
            phi = self.cfg["seed"] * 0.37 + i * 2.1
            cx = 1230 + 460 * math.sin(2 * math.pi * t / period + phi)
            cy = 540 + 230 * math.cos(2 * math.pi * t / period + phi * 1.7)
            r = 70 + 20 * i
            color = PALETTE[(aidx + i) % len(PALETTE)]
            x0, x1 = max(0, int(cx - r)), min(W, int(cx + r + 1))
            y0, y1 = max(0, int(cy - r)), min(H, int(cy + r + 1))
            yy, xx = np.ogrid[y0:y1, x0:x1]
            m = (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r
            buf[y0:y1, x0:x1][m] = color
        # 静态文字
        for x, y, mk, color in self.static_blocks:
            self.stamp(x, y, mk, color)
        # 大时点: T+ mm:ss.mmm  帧 N
        mm = int(t // 60)
        ss = t - mm * 60
        ts = f"T+{mm:02d}:{ss:06.3f} 帧{n}"
        x = (W - sum(self.glyphs[c][1] for c in ts)) // 2
        for c in ts:
            self.stamp(x, 92, self.glyphs[c], (244, 246, 250))
            x += self.glyphs[c][1]
        # 提示词横幅
        bm = self.banners[label]
        self.stamp((W - bm[1]) // 2, 852, bm, (250, 214, 116))
        # 进度轨道 + 位置标记
        buf[962:970, 240:1680] = 70
        mx = 240 + int(1440 * min(t / self.duration, 1.0))
        buf[956:976, mx - 5:mx + 5] = (240, 240, 244)
        # 帧码条: 底板 + 26 块
        buf[FC_Y - 16:FC_Y + FC_B + 16, FC_X - 16:FC_X + FC_N * FC_B + 16] = 64
        bits = FC_GUARD + [(n >> k) & 1 for k in range(FC_DATA_BITS - 1, -1, -1)]
        for i, b in enumerate(bits):
            buf[FC_Y:FC_Y + FC_B, FC_X + i * FC_B:FC_X + (i + 1) * FC_B] = 235 if b else 18
        return buf


def ffmpeg_exe() -> str:
    env = os.environ.get("FFMPEG_BIN")
    if env:
        return env
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return "ffmpeg"


def encode_video(cfg: dict, duration: int, out_path: Path) -> int:
    r = Renderer(cfg, duration)
    ff = ffmpeg_exe()
    cmd = [ff, "-y", "-loglevel", "error",
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
           "-an", "-c:v", "libvpx-vp9", "-row-mt", "1", "-threads", "1",
           "-cpu-used", "5", "-deadline", "realtime",
           "-b:v", BITRATE, "-minrate", BITRATE, "-maxrate", BITRATE, "-bufsize", "1200k",
           "-g", "60", "-keyint_min", "60", "-auto-alt-ref", "0", "-pix_fmt", "yuv420p",
           "-movflags", "+faststart", str(out_path)]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    try:
        import fcntl
        fcntl.fcntl(proc.stdin.fileno(), 1031, 4 * 1024 * 1024)  # F_SETPIPE_SZ
    except Exception:
        pass
    t0 = time.time()
    for n in range(r.n_frames):
        proc.stdin.write(r.render(n).tobytes())
        if n % 600 == 599:
            fps = (n + 1) / (time.time() - t0)
            print(f"[{cfg['id']}] {n + 1}/{r.n_frames} 帧 ({fps:.0f} fps)", flush=True)
    proc.stdin.close()
    if proc.wait() != 0:
        raise RuntimeError(f"ffmpeg 编码失败: {cfg['id']}")
    return out_path.stat().st_size


def make_hls(vid: str, original: Path) -> str:
    out_dir = MEDIA / "hls" / vid
    out_dir.mkdir(parents=True, exist_ok=True)
    ff = ffmpeg_exe()
    # VP9 只能走 fMP4 分片（TS 容器不支持 VP9）
    subprocess.run([ff, "-y", "-loglevel", "error", "-i", str(original),
                    "-c", "copy", "-hls_time", "2", "-hls_segment_type", "fmp4",
                    "-hls_playlist_type", "vod",
                    "-hls_segment_filename", str(out_dir / "seg_%04d.m4s"),
                    str(out_dir / "index.m3u8")], check=True)
    return f"hls/{vid}/index.m3u8"


def make_sprites(vid: str, original: Path, duration: int) -> dict:
    out_dir = MEDIA / "sprites" / vid
    out_dir.mkdir(parents=True, exist_ok=True)
    ff = ffmpeg_exe()
    subprocess.run([ff, "-y", "-loglevel", "error", "-i", str(original),
                    "-vf", "fps=2,scale=160:90,tile=10x6:nb_frames=60:margin=0:padding=0",
                    "-q:v", "4", str(out_dir / "sheet_%03d.jpg")], check=True)
    sheets = len(list(out_dir.glob("sheet_*.jpg")))
    return {"interval": 0.5, "cols": 10, "rows": 6, "perSheet": 60,
            "w": 160, "h": 90, "sheets": sheets,
            "urlPattern": f"sprites/{vid}/sheet_%03d.jpg"}


def build_one(cfg: dict) -> dict:
    duration = 480
    original = MEDIA / "originals" / f"{cfg['id']}.mp4"
    size = encode_video(cfg, duration, original)
    assert size >= MIN_BYTES, f"{cfg['id']} 原始媒体不足 70MiB: {size}"
    hls = make_hls(cfg["id"], original)
    sprites = make_sprites(cfg["id"], original, duration)
    print(f"[{cfg['id']}] 完成 {size / 1024 / 1024:.1f} MiB, 雪碧 {sprites['sheets']} 张", flush=True)
    return {"id": cfg["id"], "roleKey": cfg["roleKey"], "actorKey": cfg["actorKey"],
            "actorLabel": cfg["actorLabel"], "version": cfg["version"],
            "durationSec": duration, "originalBytes": size,
            "original": f"originals/{cfg['id']}.mp4", "hls": hls, "sprites": sprites}


def make_feedback_clip(clip: dict) -> dict:
    """从合规原片切出 8s 反馈片段（VP9/WebM，开源 Chromium 可直接解码）。

    受控不合规片段不在 FEEDBACK_CLIPS 中，因此不会产生任何文件——
    没有文件就没有 URL，前端也无从发起请求。
    """
    rel = clip["path"]
    out = MEDIA / rel
    out.parent.mkdir(parents=True, exist_ok=True)
    src = MEDIA / "originals" / f"{clip['sourceVideo']}.mp4"
    assert src.exists(), f"反馈片段源片不存在: {src}"
    ff = ffmpeg_exe()
    subprocess.run([ff, "-y", "-loglevel", "error",
                    "-ss", str(clip["startSec"]), "-i", str(src),
                    "-t", str(clip["duration"]),
                    "-an", "-c:v", "libvpx-vp9", "-row-mt", "1",
                    "-cpu-used", "5", "-deadline", "realtime",
                    "-b:v", "1700k", "-minrate", "1700k", "-maxrate", "1700k",
                    "-g", "60", "-keyint_min", "60", "-auto-alt-ref", "0",
                    "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(out)], check=True)
    return {"id": clip["id"], "path": rel,
            "sourceVideo": clip["sourceVideo"], "startSec": clip["startSec"],
            "durationSec": clip["duration"], "bytes": out.stat().st_size}


def build_feedback_clips() -> list:
    return [make_feedback_clip(c) for c in FEEDBACK_CLIPS]


def main():
    only = sys.argv[1] if len(sys.argv) > 1 else None
    # 独立模式：只（重新）生成反馈片段，复用已存在的 originals，不重跑 40 分钟主流程
    if only == "clips":
        clips = build_feedback_clips()
        manifest_path = MEDIA / "manifest.json"
        manifest = json.loads(manifest_path.read_text("utf-8")) if manifest_path.exists() else {}
        manifest["feedbackClips"] = clips
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
        print(f"反馈片段完成: {len(clips)} 条", flush=True)
        return
    for d in ("originals", "hls", "sprites", "frames", "incoming", "feedback"):
        (MEDIA / d).mkdir(parents=True, exist_ok=True)
    cfgs = [c for c in VIDEOS if only is None or c["id"] == only]
    t0 = time.time()
    entries = []
    if cfgs:
        with ProcessPoolExecutor(max_workers=len(cfgs)) as ex:
            entries = list(ex.map(build_one, cfgs))
    # 12s v2 上传测试片（仅生成原始 mp4，上传时由服务端转码）
    up = dict(UPLOAD_CLIP)
    up_path = MEDIA / "incoming" / f"{up['id']}.mp4"
    if only is None or only == up["id"]:
        size = encode_video(up, up["duration"], up_path)
        print(f"[upload-{up['id']}] {size / 1024 / 1024:.1f} MiB", flush=True)
    # 合规反馈片段（受控片段无任何产物）
    feedback_clips = build_feedback_clips() if only is None else []
    manifest = {
        "fps": FPS, "duration": 480,
        "framecode": {"x": FC_X, "y": FC_Y, "block": FC_B, "count": FC_N,
                      "guard": FC_GUARD, "dataBits": FC_DATA_BITS},
        "videos": entries,
        "uploads": [{"id": up["id"], "roleKey": up["roleKey"], "actorKey": up["actorKey"],
                     "version": up["version"], "durationSec": up["duration"],
                     "path": f"incoming/{up['id']}.mp4"}],
        "feedbackClips": feedback_clips,
    }
    if only is None:
        (MEDIA / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
        (MEDIA / ".done").write_text("ok")
    print(f"全部完成, 用时 {time.time() - t0:.0f}s", flush=True)


if __name__ == "__main__":
    main()
