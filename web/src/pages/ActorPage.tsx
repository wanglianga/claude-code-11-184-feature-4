import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  api,
  type CommentItem,
  type Invitation,
  type Role,
  type Submission,
} from '../api';
import { formatTime } from '../framecode';

const STATUS_LABEL: Record<string, string> = {
  processing: '转码中',
  ready: '已上架',
  withdrawn: '已撤回',
  failed: '转码失败',
};

export default function ActorPage() {
  const [roles, setRoles] = useState<Role[]>([]);
  const [subs, setSubs] = useState<Submission[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [comments, setComments] = useState<(CommentItem & { subLabel: string })[]>([]);
  const [roleKey, setRoleKey] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');

  const load = useCallback(async () => {
    const [r, s, inv] = await Promise.all([
      api.get('/api/roles'),
      api.get('/api/submissions'),
      api.get('/api/invitations'),
    ]);
    setRoles(r.roles);
    setSubs(s.submissions);
    setInvitations(inv.invitations);
    const all: (CommentItem & { subLabel: string })[] = [];
    for (const sub of s.submissions as Submission[]) {
      const c = await api.get(`/api/submissions/${sub.id}/comments`);
      for (const item of c.comments as CommentItem[]) {
        all.push({ ...item, subLabel: `${sub.roleName} v${sub.version}` });
      }
    }
    all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    setComments(all);
  }, []);

  useEffect(() => {
    load().catch(console.error);
  }, [load]);

  // 转码中的提交轮询
  useEffect(() => {
    if (!subs.some((s) => s.status === 'processing')) return;
    const t = setTimeout(() => load().catch(console.error), 2000);
    return () => clearTimeout(t);
  }, [subs, load]);

  const upload = async () => {
    if (!file || !roleKey) return;
    setBusy(true);
    try {
      const form = new FormData();
      form.append('roleKey', roleKey);
      form.append('file', file);
      await api.postForm('/api/submissions', form);
      setFile(null);
      setToast('已提交，后台转码中…');
      setTimeout(() => setToast(''), 3000);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async (id: string) => {
    await api.post(`/api/submissions/${id}/withdraw`);
    await load();
  };

  return (
    <div className="page actor-page">
      <h2>演员工作台</h2>
      <p className="nav-entry">
        <Link className="btn btn-primary" data-testid="nav-my-feedback" to="/my-feedback">
          查看我的选角反馈
        </Link>
      </p>

      <section>
        <h3>提交新片（按角色）</h3>
        <div className="upload-row">
          <select
            data-testid="role-select"
            value={roleKey}
            onChange={(e) => setRoleKey(e.target.value)}
          >
            <option value="">选择角色…</option>
            {roles.map((r) => (
              <option key={r.key} value={r.key}>
                {r.name}
              </option>
            ))}
          </select>
          <input
            data-testid="file-input"
            type="file"
            accept="video/mp4,video/*"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          <button
            className="btn btn-primary"
            data-testid="upload-btn"
            disabled={!file || !roleKey || busy}
            onClick={upload}
          >
            {busy ? '上传中…' : '提交'}
          </button>
        </div>
        <p className="muted">同一角色重复提交会自动递增版次（v1、v2…），旧版次与旧评语保留。</p>
      </section>

      <section>
        <h3>我的提交</h3>
        <table className="data-table" data-testid="my-submissions">
          <thead>
            <tr>
              <th>角色</th><th>版次</th><th>状态</th><th>时长</th><th>原始大小</th><th>提交时间</th><th></th>
            </tr>
          </thead>
          <tbody>
            {subs.map((s) => (
              <tr key={s.id} data-submission-id={s.id} data-status={s.status}>
                <td>{s.roleName}</td>
                <td>v{s.version}</td>
                <td>{STATUS_LABEL[s.status]}</td>
                <td>{s.durationSec ? formatTime(s.durationSec) : '—'}</td>
                <td>{s.originalBytes ? `${(s.originalBytes / 1024 / 1024).toFixed(1)} MiB` : '—'}</td>
                <td>{new Date(s.createdAt).toLocaleString('zh-CN')}</td>
                <td>
                  {s.status === 'ready' && (
                    <button className="btn btn-ghost" data-testid={`withdraw-${s.id}`} onClick={() => withdraw(s.id)}>
                      撤回
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h3>收到的评语（评委匿名）</h3>
        <ul className="comment-list" data-testid="actor-comments">
          {comments.map((c) => (
            <li key={c.id} data-comment-id={c.id}>
              <span className="muted">{c.subLabel}</span>
              <img src={c.frameUrl} alt="帧" loading="lazy" />
              <span className="comment-text">{c.text}</span>
              <span className="judge-label">{c.judge.displayName}</span>
              <Link className="link" to={`/comments/${c.id}`}>详情</Link>
            </li>
          ))}
          {comments.length === 0 && <li className="muted">暂无评语</li>}
        </ul>
      </section>

      <section>
        <h3>复试邀请</h3>
        <ul className="invite-list" data-testid="actor-invitations">
          {invitations.map((i) => (
            <li key={i.id}>
              <b>{i.role_name} v{i.version}</b> · {i.judge?.displayName} ·{' '}
              {new Date(i.created_at).toLocaleString('zh-CN')}
              <div>{i.message || '（无留言）'}</div>
            </li>
          ))}
          {invitations.length === 0 && <li className="muted">暂无邀请</li>}
        </ul>
      </section>
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
