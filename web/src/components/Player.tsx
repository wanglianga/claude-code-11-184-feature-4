import Hls from 'hls.js';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import type { SpriteMeta } from '../api';
import { captureVideoFrame, formatTime } from '../framecode';

export interface PlayerHandle {
  video: () => HTMLVideoElement | null;
}

interface Props {
  hlsUrl: string;
  sprites: SpriteMeta | null;
  durationSec: number;
  initialTime?: number;
  playerId?: string;
}

function sheetUrl(pattern: string, idx: number) {
  return pattern.replace('%03d', String(idx + 1).padStart(3, '0'));
}

/** HLS 播放器：自定义进度条 + 悬停/拖动雪碧预览 + 帧码实测画面时点 */
const Player = forwardRef<PlayerHandle, Props>(function Player(
  { hlsUrl, sprites, durationSec, initialTime, playerId },
  ref,
) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [now, setNow] = useState(0);
  const [decoded, setDecoded] = useState<number | null>(null);
  const [hoverT, setHoverT] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [seeking, setSeeking] = useState(false);
  const [spritesReady, setSpritesReady] = useState(false);
  const loadedSheets = useRef<Set<number>>(new Set());
  const [, forceRender] = useState(0);

  useImperativeHandle(ref, () => ({ video: () => videoRef.current }), []);

  // ---- HLS 挂载 ----
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let hls: Hls | null = null;
    if (Hls.isSupported()) {
      hls = new Hls({
        maxBufferLength: 4,
        maxMaxBufferLength: 8,
        startPosition: initialTime && initialTime > 0 ? initialTime : -1,
      });
      hls.loadSource(hlsUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (initialTime && initialTime > 0) video.currentTime = initialTime;
      });
    } else {
      video.src = hlsUrl;
    }
    return () => {
      hls?.destroy();
    };
  }, [hlsUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- 雪碧图预载（进入评阅即后台拉取本片全部预览图） ----
  useEffect(() => {
    if (!sprites) return;
    loadedSheets.current = new Set();
    setSpritesReady(false);
    let done = 0;
    for (let i = 0; i < sprites.sheets; i++) {
      const img = new Image();
      const finish = () => {
        loadedSheets.current.add(i);
        done += 1;
        if (done >= sprites.sheets) setSpritesReady(true);
        forceRender((x) => x + 1);
      };
      img.onload = finish;
      img.onerror = finish;
      img.src = sheetUrl(sprites.urlPattern, i);
    }
  }, [sprites]);

  // ---- 播放状态/时间跟踪 ----
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onSeeking = () => setSeeking(true);
    const onSeeked = () => setSeeking(false);
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('seeked', onSeeked);
    const timer = window.setInterval(() => {
      setNow(video.currentTime);
      // 帧码实测：进度条到位≠画面到位，以烧录在画面里的帧码为准
      if (video.readyState >= 2 && video.videoWidth > 0) {
        try {
          const { decodedSec } = captureVideoFrame(video);
          setDecoded(decodedSec);
        } catch {
          /* 跨域或尚未就绪 */
        }
      }
    }, 250);
    return () => {
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('seeking', onSeeking);
      video.removeEventListener('seeked', onSeeked);
      window.clearInterval(timer);
    };
  }, []);

  // ---- 进度条交互 ----
  const timeAtClientX = useCallback(
    (clientX: number) => {
      const bar = barRef.current;
      if (!bar) return 0;
      const rect = bar.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      return ratio * durationSec;
    },
    [durationSec],
  );

  const onPointerDown = (e: React.PointerEvent) => {
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    setDragging(true);
    setHoverT(timeAtClientX(e.clientX));
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (e.buttons === 0 && !dragging) {
      setHoverT(timeAtClientX(e.clientX));
    } else if (dragging || (e.buttons & 1) === 1) {
      setHoverT(timeAtClientX(e.clientX));
    }
  };
  const finishDrag = (e: React.PointerEvent) => {
    if (dragging) {
      const t = timeAtClientX(e.clientX);
      const video = videoRef.current;
      if (video) video.currentTime = t;
      setDragging(false);
    }
  };

  const stepFrame = (dir: 1 | -1) => {
    const video = videoRef.current;
    if (!video) return;
    video.pause();
    video.currentTime = Math.min(
      durationSec,
      Math.max(0, video.currentTime + dir / 30),
    );
    setNow(video.currentTime);
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play();
    else video.pause();
  };

  // ---- 预览缩略图定位 ----
  let preview: { url: string; x: number; y: number; t: number; sheet: number; ready: boolean } | null =
    null;
  if (hoverT !== null && sprites) {
    const idx = Math.min(
      sprites.sheets * sprites.perSheet - 1,
      Math.max(0, Math.round(hoverT / sprites.interval)),
    );
    const sheet = Math.floor(idx / sprites.perSheet);
    const within = idx % sprites.perSheet;
    preview = {
      url: sheetUrl(sprites.urlPattern, sheet),
      x: (within % sprites.cols) * sprites.w,
      y: Math.floor(within / sprites.cols) * sprites.h,
      t: idx * sprites.interval,
      sheet,
      ready: loadedSheets.current.has(sheet),
    };
  }

  const playedPct = Math.min(100, (now / durationSec) * 100);
  const hoverPct = hoverT !== null ? Math.min(100, (hoverT / durationSec) * 100) : null;

  return (
    <div
      className="player"
      data-player-id={playerId ?? ''}
      data-sprites-ready={spritesReady ? 'true' : 'false'}
    >
      <video
        ref={videoRef}
        className="player-video"
        playsInline
        preload="auto"
        data-testid="video"
      />
      <div className="player-controls">
        <button className="btn" data-testid="playpause" onClick={togglePlay}>
          {playing ? '暂停' : '播放'}
        </button>
        <button className="btn btn-ghost" data-testid="frame-back" onClick={() => stepFrame(-1)}>
          −1帧
        </button>
        <button className="btn btn-ghost" data-testid="frame-fwd" onClick={() => stepFrame(1)}>
          +1帧
        </button>
        <span className="time-readout">
          进度条 <b data-testid="time-current">{formatTime(now)}</b> / {formatTime(durationSec)}
          {'　'}画面帧码{' '}
          <b data-testid="time-decoded" data-decoded={decoded ?? ''}>
            {decoded !== null ? formatTime(decoded) : '—'}
          </b>
          {seeking && <em className="seeking-hint">（ seek 中，画面尚未到位 ）</em>}
        </span>
      </div>
      <div
        ref={barRef}
        className="scrub-bar"
        data-testid="scrub-bar"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={() => setDragging(false)}
        onPointerLeave={() => {
          if (!dragging) setHoverT(null);
        }}
      >
        <div className="scrub-track" />
        <div className="scrub-played" style={{ width: `${playedPct}%` }} />
        {hoverPct !== null && <div className="scrub-handle" style={{ left: `${hoverPct}%` }} />}
        {preview && sprites && hoverPct !== null && (
          <div
            className="scrub-preview"
            style={{ left: `clamp(0px, calc(${hoverPct}% - ${sprites.w / 2}px), calc(100% - ${sprites.w}px))` }}
          >
            <div
              className="scrub-thumb"
              data-testid="scrub-thumb"
              data-preview-ready={preview.ready ? 'true' : 'false'}
              data-preview-time={preview.t}
              style={{
                backgroundImage: `url(${preview.url})`,
                backgroundPosition: `-${preview.x}px -${preview.y}px`,
                width: sprites.w,
                height: sprites.h,
              }}
            />
            <div className="scrub-time">{formatTime(preview.t)}</div>
          </div>
        )}
      </div>
    </div>
  );
});

export default Player;
