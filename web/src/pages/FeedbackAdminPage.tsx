import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type FeedbackClip, type FeedbackPacket } from '../api';
import { formatTime } from '../framecode';

const PACKET_STATUS: Record<string, string> = {
  draft: '草稿·待确认',
  approved: '已批准·本人可见',
  superseded: '已被重发取代',
};

const CLIP_STATUS: Record<string, string> = {
  approved: '获准',
  withdrawn: '已撤回',
  replaced: '已被替换',
  controlled: '受控不合规',
};

/** 合规片段的受控媒体播放器；受控/撤回/替换片段不渲染任何可请求元素。 */
function ClipVideo({ clip, testidPrefix }: { clip: FeedbackClip; testidPrefix: string }) {
  if (!clip.mediaUrl) return null;
  return (
    <video
      data-testid={`${testidPrefix}-${clip.id}`}
      data-clip-id={clip.id}
      className="feedback-video"
      src={clip.mediaUrl}
      controls
      preload="none"
      playsInline
    />
  );
}

function LinkButtons({ clip, testidPrefix }: { clip: FeedbackClip; testidPrefix: string }) {
  const [toast, setToast] = useState('');
  if (!clip.linkUrl) return null;
  const full = `${window.location.origin}${clip.linkUrl}`;
  const copy = async () => {
    await navigator.clipboard.writeText(full);
    setToast('已复制站内时点链接');
    setTimeout(() => setToast(''), 2000);
  };
  return (
    <span className="link-row">
      <Link className="btn btn-ghost" data-testid={`open-${testidPrefix}-${clip.id}`} to={clip.linkUrl}>
        打开站内时点链接{clip.linkTimeSec !== null ? `（${formatTime(clip.linkTimeSec)}）` : ''}
      </Link>
      <button
        type="button"
        className="btn btn-ghost"
        data-testid={`copy-${testidPrefix}-${clip.id}`}
        onClick={copy}
      >
        复制链接
      </button>
      {toast && <span className="copy-toast" data-testid="copy-toast">{toast}</span>}
    </span>
  );
}

function ClipRow({
  clip,
  canManage,
  onWithdraw,
  onReplace,
  busy,
}: {
  clip: FeedbackClip;
  canManage: boolean;
  onWithdraw: (id: string) => void;
  onReplace: (id: string) => void;
  busy: boolean;
}) {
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
        <span className={`clip-badge clip-badge-${clip.status}`}>{CLIP_STATUS[clip.status]}</span>
      </div>

      {/* 受控不合规内容：只有文字留档，没有视频、没有链接、没有可触发请求的按钮 */}
      {!clip.compliant && (
        <div className="controlled-notice" data-testid={`controlled-${clip.id}`}>
          受控不合规内容 · 仅组内留档：不生成媒体、不下发本人、不提供任何打开/播放入口
        </div>
      )}

      {clip.compliant && clip.status === 'approved' && (
        <ClipVideo clip={clip} testidPrefix="clip-video" />
      )}
      {clip.compliant && clip.status === 'withdrawn' && (
        <div className="withdrawn-notice">该片段已撤回：媒体不再可取，文字说明保留。</div>
      )}
      {clip.compliant && clip.status === 'replaced' && (
        <div className="replaced-notice">
          该片段已被单段替换（新片段 #{clip.clipNo} 已在包内获准）。
        </div>
      )}

      <p className="clip-note" data-testid={`clip-note-${clip.id}`}>
        {clip.note}
      </p>

      {/* 撤回只关闭媒体，合法链接仍可打开/复制 */}
      {clip.compliant && (clip.status === 'approved' || clip.status === 'withdrawn') && (
        <LinkButtons clip={clip} testidPrefix="link" />
      )}

      {canManage &&
        clip.compliant &&
        (clip.status === 'approved' || clip.status === 'withdrawn') && (
          <span className="clip-actions">
            {clip.status === 'approved' && (
              <button
                type="button"
                className="btn"
                data-testid={`withdraw-${clip.id}`}
                disabled={busy}
                onClick={() => onWithdraw(clip.id)}
              >
                撤回此段
              </button>
            )}
            <button
              type="button"
              className="btn"
              data-testid={`replace-${clip.id}`}
              disabled={busy}
              onClick={() => onReplace(clip.id)}
            >
              单段替换
            </button>
          </span>
        )}
    </li>
  );
}

export default function FeedbackAdminPage() {
  const [packets, setPackets] = useState<FeedbackPacket[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');

  const load = useCallback(async () => {
    const d = await api.get('/api/feedback/packets');
    setPackets(d.packets);
  }, []);

  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [load]);

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2500);
  };

  const run = async (fn: () => Promise<void>, msg: string) => {
    setBusy(true);
    try {
      await fn();
      await load();
      flash(msg);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // 同名演员按 username 区分；最新包排在前面
  const byActor = new Map<string, FeedbackPacket[]>();
  for (const p of packets) {
    const key = p.actor.id;
    byActor.set(key, [...(byActor.get(key) ?? []), p]);
  }

  return (
    <div className="page feedback-admin" data-testid="feedback-admin">
      <h2>选角组反馈管理（组内预览 · 确认 · 撤回 · 重发）</h2>
      {error && <p className="error">{error}</p>}

      {[...byActor.entries()].map(([actorId, list]) => {
        const latest = list[0];
        return (
          <section key={actorId} className="feedback-actor-block" data-actor-id={actorId}>
            <h3>
              {latest.actor.displayName}
              <span className="muted">（账号 {latest.actor.username}，同名演员以账号区分）</span>
            </h3>
            {list.map((p) => (
              <div
                key={p.id}
                className="feedback-packet card"
                data-packet-id={p.id}
                data-packet-status={p.status}
              >
                <div className="packet-head">
                  <span className={`packet-badge packet-badge-${p.status}`}>
                    {PACKET_STATUS[p.status]}
                  </span>
                  <span className="muted">
                    包 {p.id} · 片段 {p.clips.length} 段（获准{' '}
                    {p.clips.filter((c) => c.compliant && c.status === 'approved').length} / 受控{' '}
                    {p.clips.filter((c) => !c.compliant).length} / 撤回{' '}
                    {p.clips.filter((c) => c.status === 'withdrawn').length} / 替换{' '}
                    {p.clips.filter((c) => c.status === 'replaced').length}）
                  </span>
                  {p.replacesPacketId && (
                    <span className="muted">整份重发自 {p.replacesPacketId}</span>
                  )}
                </div>

                <blockquote className="packet-note" data-testid={`packet-note-${p.id}`}>
                  {p.note}
                </blockquote>

                <ul className="feedback-clip-list" data-testid={`clip-list-${p.id}`}>
                  {p.clips.map((c) => (
                    <ClipRow
                      key={c.id}
                      clip={c}
                      busy={busy}
                      canManage={p.status !== 'superseded'}
                      onWithdraw={(id) =>
                        run(
                          () => api.post(`/api/feedback/clips/${id}/withdraw`),
                          '片段已撤回：文字保留，媒体下一次访问不可取得',
                        )
                      }
                      onReplace={(id) =>
                        run(
                          () => api.post(`/api/feedback/clips/${id}/replace`),
                          '单段替换完成：旧段留痕，新段立即获准',
                        )
                      }
                    />
                  ))}
                </ul>

                <div className="packet-actions">
                  {p.status === 'draft' && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      data-testid={`approve-${p.id}`}
                      disabled={busy}
                      onClick={() =>
                        run(
                          () => api.post(`/api/feedback/packets/${p.id}/approve`),
                          '已确认批准：本人现在可以读取获准部分',
                        )
                      }
                    >
                      确认批准并送达本人
                    </button>
                  )}
                  {p.status !== 'superseded' && (
                    <button
                      type="button"
                      className="btn"
                      data-testid={`resend-${p.id}`}
                      disabled={busy}
                      onClick={() =>
                        run(
                          () => api.post(`/api/feedback/packets/${p.id}/resend`),
                          '已整份重发：旧包作废，新草稿仅复制仍获准片段与全部文字说明',
                        )
                      }
                    >
                      整份重发
                    </button>
                  )}
                </div>
              </div>
            ))}
          </section>
        );
      })}
      {packets.length === 0 && <p className="muted">暂无反馈包</p>}
      {toast && <div className="toast" data-testid="toast">{toast}</div>}
    </div>
  );
}
