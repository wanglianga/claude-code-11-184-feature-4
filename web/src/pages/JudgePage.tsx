import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type CommentItem, type Invitation, type Role, type Submission } from '../api';
import { formatTime } from '../framecode';

export default function JudgePage() {
  const [roles, setRoles] = useState<Role[]>([]);
  const [subs, setSubs] = useState<Submission[]>([]);
  const [myComments, setMyComments] = useState<CommentItem[]>([]);
  const [myInvites, setMyInvites] = useState<Invitation[]>([]);

  const load = useCallback(async () => {
    const [r, s, c, i] = await Promise.all([
      api.get('/api/roles'),
      api.get('/api/submissions'),
      api.get('/api/my/comments'),
      api.get('/api/invitations'),
    ]);
    setRoles(r.roles);
    setSubs(s.submissions);
    setMyComments(c.comments);
    setMyInvites(i.invitations);
  }, []);

  useEffect(() => {
    load().catch(console.error);
  }, [load]);

  return (
    <div className="page judge-page">
      <h2>评阅大厅（匿名评片）</h2>
      <p className="nav-entry">
        <Link className="btn btn-primary" data-testid="nav-feedback-admin" to="/feedback">
          选角反馈：组内预览 / 确认 / 撤回 / 重发
        </Link>
      </p>
      {roles.map((role) => {
        const list = subs.filter((s) => s.roleKey === role.key);
        return (
          <section key={role.key}>
            <h3>{role.name}</h3>
            <p className="muted">{role.description}</p>
            <div className="card-row">
              {list.map((s) => (
                <div className="card" key={s.id} data-submission-id={s.id}>
                  <div className="card-title">
                    {s.actor.displayName} · v{s.version}
                  </div>
                  <div className="muted">
                    时长 {s.durationSec ? formatTime(s.durationSec) : '—'} · 评语 {s.commentCount ?? 0}
                  </div>
                  <Link className="btn btn-primary" data-testid={`review-${s.id}`} to={`/review/${s.id}`}>
                    进入评阅
                  </Link>
                </div>
              ))}
              {list.length === 0 && <p className="muted">暂无在架提交</p>}
            </div>
          </section>
        );
      })}

      <section>
        <h3>我的评语</h3>
        <ul className="comment-list" data-testid="judge-comments">
          {myComments.map((c) => (
            <li key={c.id} data-comment-id={c.id}>
              <span className="muted">
                {c.roleName} v{c.version} · {c.actorName}
              </span>
              <img src={c.frameUrl} alt="帧" loading="lazy" />
              <span className="comment-text">{c.text}</span>
              <Link className="link" to={`/comments/${c.id}`}>详情</Link>
            </li>
          ))}
          {myComments.length === 0 && <li className="muted">暂无评语</li>}
        </ul>
      </section>

      <section>
        <h3>我发出的复试邀请</h3>
        <ul className="invite-list">
          {myInvites.map((i) => (
            <li key={i.id}>
              <b>{i.role_name} v{i.version}</b> → {i.actor_name} ·{' '}
              {new Date(i.created_at).toLocaleString('zh-CN')}
              <div>{i.message || '（无留言）'}</div>
            </li>
          ))}
          {myInvites.length === 0 && <li className="muted">暂无邀请</li>}
        </ul>
      </section>
    </div>
  );
}
