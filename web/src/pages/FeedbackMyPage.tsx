import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type FeedbackClip, type FeedbackPacket } from '../api';
import { formatTime } from '../framecode';

/**
 * 本人反馈页：服务端只返回本人当前 approved 包中 compliant+approved 的片段。
 * 受控不合规片段、草稿、已撤回/已替换段、被重发取代的旧包都不会出现在响应里。
 */
export default function FeedbackMyPage() {
  const [packet, setPacket] = useState<FeedbackPacket | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api
      .get('/api/feedback/my')
      .then((d) => setPacket(d.packet))
      .catch((e) => setError(e.message))
      .finally(() => setLoaded(true));
  }, []);

  if (error) return <div className="page"><p className="error">{error}</p></div>;
  if (!loaded) return <div className="loading">加载中…</div>;

  return (
    <div className="page feedback-mine" data-testid="feedback-mine">
      <h2>我的选角反馈</h2>
      {!packet && (
        <p className="muted" data-testid="feedback-empty">
          暂无获准反馈。选角组确认批准后，你才能在这里看到与本人相关的获准内容。
        </p>
      )}
      {packet && (
        <div className="feedback-packet card" data-packet-id={packet.id} data-testid="feedback-packet">
          <p className="muted">
            批准时间：{packet.approvedAt ? new Date(packet.approvedAt).toLocaleString('zh-CN') : '—'}
          </p>

          {/* 文字说明始终保留（撤回只影响片段媒体，不影响文字） */}
          <h3>选角组说明</h3>
          <blockquote className="packet-note" data-testid="feedback-note">
            {packet.note}
          </blockquote>

          <h3>获准动作片段（{packet.clips.length}）</h3>
          <ul className="feedback-clip-list" data-testid="my-clip-list">
            {packet.clips.map((c) => (
              <MyClip key={c.id} clip={c} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function MyClip({ clip }: { clip: FeedbackClip }) {
  const [toast, setToast] = useState('');
  const copy = async () => {
    if (!clip.linkUrl) return;
    await navigator.clipboard.writeText(`${window.location.origin}${clip.linkUrl}`);
    setToast('已复制站内时点链接');
    setTimeout(() => setToast(''), 2000);
  };
  return (
    <li
      className="feedback-clip"
      data-clip-id={clip.id}
      data-clip-status={clip.status}
      data-compliant={String(clip.compliant)}
    >
      <div className="clip-head">
        <b>
          {clip.title} #{clip.clipNo}
        </b>
        <span className={`clip-badge clip-badge-${clip.status}`}>
          {clip.status === 'withdrawn'
            ? '已撤回·文字保留'
            : clip.status === 'replaced'
              ? '已被替换·文字保留'
              : '获准'}
        </span>
      </div>
      {/* 获准段才有 mediaUrl；撤回/替换段服务端不下发 URL，这里不渲染任何媒体元素 */}
      {clip.mediaUrl && (
        <video
          data-testid={`my-clip-video-${clip.id}`}
          data-clip-id={clip.id}
          className="feedback-video"
          src={clip.mediaUrl}
          controls
          preload="none"
          playsInline
        />
      )}
      {clip.status === 'withdrawn' && (
        <div className="withdrawn-notice" data-testid={`my-withdrawn-${clip.id}`}>
          该片段已被选角组撤回，无法再播放；下方说明文字与合法站内时点链接仍可使用。
        </div>
      )}
      {clip.status === 'replaced' && (
        <div className="replaced-notice" data-testid={`my-replaced-${clip.id}`}>
          该片段已被单段替换，新版片段见同序号获准条目；本说明文字与链接保留留痕。
        </div>
      )}
      <p className="clip-note" data-testid={`my-clip-note-${clip.id}`}>
        {clip.note}
      </p>
      {clip.linkUrl && (
        <span className="link-row">
          <Link
            className="btn btn-primary"
            data-testid={`my-open-${clip.id}`}
            to={clip.linkUrl}
          >
            打开站内时点链接{clip.linkTimeSec !== null ? `（${formatTime(clip.linkTimeSec)}）` : ''}
          </Link>
          <button
            type="button"
            className="btn"
            data-testid={`my-copy-${clip.id}`}
            onClick={copy}
          >
            复制链接
          </button>
          {toast && <span className="copy-toast" data-testid="my-copy-toast">{toast}</span>}
        </span>
      )}
    </li>
  );
}
