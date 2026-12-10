import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  api,
  type CommentItem,
  type Role,
  type Submission,
} from '../api';
import Player, { type PlayerHandle } from '../components/Player';
import { captureVideoFrame, formatTime } from '../framecode';

interface Captured {
  blob: Blob;
  url: string;
  decodedSec: number | null;
  playerSec: number;
}

export default function ReviewPage() {
  const { id = '' } = useParams();
  const [params] = useSearchParams();
  const nav = useNavigate();
  const [sub, setSub] = useState<Submission | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [peers, setPeers] = useState<Submission[]>([]);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [captured, setCaptured] = useState<Captured | null>(null);
  const [text, setText] = useState('');
  const [inviteMsg, setInviteMsg] = useState('');
  const [toast, setToast] = useState('');
  const [error, setError] = useState('');
  const playerRef = useRef<PlayerHandle>(null);
  const initialTime = params.get('t') ? Number(params.get('t')) : undefined;

  const load = useCallback(async () => {
    const d = await api.get(`/api/submissions/${id}`);
    setSub(d.submission);
    const c = await api.get(`/api/submissions/${id}/comments`);
    setComments(c.comments);
    const peers = await api.get(`/api/submissions?roleKey=${d.submission.roleKey}`);
    setPeers(peers.submissions.filter((s: Submission) => s.status === 'ready'));
    const roles = await api.get('/api/roles');
    setRole(roles.roles.find((r: Role) => r.key === d.submission.roleKey) ?? null);
  }, [id]);

  useEffect(() => {
    setCaptured(null);
    load().catch((e) => setError(e.message));
  }, [load]);

  // 换片返回时恢复上次位置
  useEffect(() => {
    return () => {
      const v = playerRef.current?.video();
      if (v && id) sessionStorage.setItem(`arp-pos-${id}`, String(v.currentTime));
    };
  }, [id]);

  const restoredTime =
    initialTime ??
    (sessionStorage.getItem(`arp-pos-${id}`)
      ? Number(sessionStorage.getItem(`arp-pos-${id}`))
      : undefined);

  const doCapture = () => {
    const video = playerRef.current?.video();
    if (!video) return;
    const { canvas, decodedSec } = captureVideoFrame(video);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        setCaptured({
          blob,
          url: URL.createObjectURL(blob),
          decodedSec,
          playerSec: video.currentTime,
        });
      },
      'image/jpeg',
      0.85,
    );
  };

  const submitComment = async () => {
    if (!captured || !text.trim() || !sub) return;
    const form = new FormData();
    // 评语绑定"真正看到的画面"：时点以帧码实测为准，进度条读数仅作参考
    const t = captured.decodedSec ?? captured.playerSec;
    form.append('timeSec', String(t));
    if (captured.decodedSec !== null) form.append('frameTimeSec', String(captured.decodedSec));
    form.append('text', text.trim());
    form.append('frame', captured.blob, 'frame.jpg');
    await api.postForm(`/api/submissions/${sub.id}/comments`, form);
    setText('');
    setCaptured(null);
    setToast('评语已提交');
    setTimeout(() => setToast(''), 2500);
    const c = await api.get(`/api/submissions/${id}/comments`);
    setComments(c.comments);
  };

  const sendInvite = async () => {
    if (!sub) return;
    await api.post(`/api/submissions/${sub.id}/invitations`, { message: inviteMsg });
    setInviteMsg('');
    setToast('复试邀请已发送（对演员匿名）');
    setTimeout(() => setToast(''), 2500);
  };

  const seekTo = (t: number) => {
    const v = playerRef.current?.video();
    if (v) v.currentTime = t;
  };

  if (error) return <div className="page"><p className="error">{error}</p></div>;
  if (!sub) return <div className="loading">加载中…</div>;

  return (
    <div className="page review-page">
      <div className="review-head">
        <h2>
          {sub.roleName} · 版次 v{sub.version} · {sub.actor.displayName}
        </h2>
        <span className="muted">
          时长 {sub.durationSec ? formatTime(sub.durationSec) : '—'} · 原始媒体{' '}
          {sub.originalBytes ? `${(sub.originalBytes / 1024 / 1024).toFixed(1)} MiB` : '—'}
        </span>
      </div>

      {peers.length > 1 && (
        <div className="peer-switch" data-testid="peer-switch">
          <span className="muted">同角色对照：</span>
          {peers.map((p) => (
            <button
              key={p.id}
              className={`btn btn-tab ${p.id === sub.id ? 'active' : ''}`}
              data-peer-id={p.id}
              onClick={() => nav(`/review/${p.id}`)}
            >
              {p.actor.displayName} · v{p.version}
            </button>
          ))}
        </div>
      )}

      <div className="review-grid">
        <div className="review-main">
          {sub.hlsUrl && sub.durationSec ? (
            <Player
              key={sub.id}
              ref={playerRef}
              hlsUrl={sub.hlsUrl}
              sprites={sub.sprites}
              durationSec={sub.durationSec}
              initialTime={restoredTime}
              playerId={sub.id}
            />
          ) : (
            <p className="muted">媒体处理中或不可用</p>
          )}

          <section className="composer">
            <h3>写评语（绑定真实画面）</h3>
            <div className="composer-row">
              <button className="btn" data-testid="capture-frame" onClick={doCapture}>
                记录当前画面
              </button>
              {captured && (
                <span className="muted" data-testid="capture-info">
                  已截取画面，帧码时点{' '}
                  <b>{captured.decodedSec !== null ? formatTime(captured.decodedSec) : '未识别'}</b>
                  （进度条读数 {formatTime(captured.playerSec)}）
                </span>
              )}
            </div>
            {captured && (
              <img className="capture-thumb" data-testid="capture-thumb" src={captured.url} alt="截取画面" />
            )}
            <textarea
              data-testid="comment-text"
              placeholder="对照真实画面写下依据…"
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={3}
            />
            <button
              className="btn btn-primary"
              data-testid="submit-comment"
              disabled={!captured || !text.trim()}
              onClick={submitComment}
            >
              提交评语
            </button>
          </section>
        </div>

        <aside className="review-side">
          <section>
            <h3>评语（{comments.length}）</h3>
            <ul className="comment-list" data-testid="comment-list">
              {comments.map((c) => (
                <li key={c.id} data-comment-id={c.id}>
                  <button className="link" onClick={() => seekTo(c.timeSec)}>
                    {formatTime(c.timeSec)}
                  </button>
                  <img src={c.frameUrl} alt="帧" loading="lazy" />
                  <span className="comment-text">{c.text}</span>
                  <Link className="link" to={`/comments/${c.id}`}>
                    详情
                  </Link>
                </li>
              ))}
              {comments.length === 0 && <li className="muted">暂无评语</li>}
            </ul>
          </section>

          <section>
            <h3>角色说明</h3>
            {role ? (
              <>
                <p className="role-desc" data-testid="role-desc">{role.description}</p>
                <details>
                  <summary>提示词脚本（{role.prompts.length} 条）</summary>
                  <ul className="prompt-list">
                    {role.prompts.map(([t, label]) => (
                      <li key={t}>
                        <button className="link" onClick={() => seekTo(t)}>
                          {formatTime(t)}
                        </button>{' '}
                        {label}
                      </li>
                    ))}
                  </ul>
                </details>
              </>
            ) : (
              <p className="muted">加载中…</p>
            )}
          </section>

          <section>
            <h3>复试邀请</h3>
            <textarea
              data-testid="invite-text"
              placeholder="邀请说明（演员看到的落款为匿名评委）"
              value={inviteMsg}
              onChange={(e) => setInviteMsg(e.target.value)}
              rows={2}
            />
            <button className="btn" data-testid="send-invite" onClick={sendInvite}>
              发送复试邀请
            </button>
          </section>
        </aside>
      </div>
      {toast && <div className="toast" data-testid="toast">{toast}</div>}
    </div>
  );
}
