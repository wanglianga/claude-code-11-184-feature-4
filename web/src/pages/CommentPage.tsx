import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type CommentItem, type Role, type Submission } from '../api';
import { formatTime } from '../framecode';

interface Detail {
  comment: CommentItem;
  submission: Submission;
  role: Role;
  reviewUrl: string;
}

/** 评语详情：查回真实画面（截帧）、原片（对应版次）与角色说明 */
export default function CommentPage() {
  const { id = '' } = useParams();
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get(`/api/comments/${id}`).then(setD).catch((e) => setError(e.message));
  }, [id]);

  if (error) return <div className="page"><p className="error">{error}</p></div>;
  if (!d) return <div className="loading">加载中…</div>;

  const { comment, submission, role } = d;
  return (
    <div className="page comment-page" data-testid="comment-detail" data-comment-id={comment.id}>
      <h2>评语详情</h2>
      <div className="comment-detail-grid">
        <div>
          <h3>真实画面（提交时截帧）</h3>
          <img
            className="frame-image"
            data-testid="comment-frame"
            src={comment.frameUrl}
            alt="评语对应的真实画面"
          />
        </div>
        <div>
          <table className="meta-table">
            <tbody>
              <tr>
                <td>角色 / 版次</td>
                <td data-testid="comment-version">
                  {submission.roleName} · v{submission.version}
                </td>
              </tr>
              <tr>
                <td>演员</td>
                <td>{submission.actor.displayName}</td>
              </tr>
              <tr>
                <td>画面帧码时点</td>
                <td data-testid="comment-frame-time">
                  {comment.frameTimeSec !== null ? formatTime(comment.frameTimeSec) : '未识别'}
                </td>
              </tr>
              <tr>
                <td>评语</td>
                <td>{comment.judge.displayName}</td>
              </tr>
              <tr>
                <td>时间</td>
                <td>{new Date(comment.createdAt).toLocaleString('zh-CN')}</td>
              </tr>
            </tbody>
          </table>
          <blockquote className="comment-quote" data-testid="comment-text-view">{comment.text}</blockquote>
          <div className="comment-actions">
            <Link className="btn btn-primary" data-testid="open-origin" to={d.reviewUrl}>
              查看原片并定位到 {formatTime(comment.timeSec)}
            </Link>
            {submission.originalUrl && (
              <a className="btn" data-testid="download-origin" href={submission.originalUrl} download>
                下载原片（v{submission.version}）
              </a>
            )}
          </div>
          <section className="role-panel">
            <h3>角色说明 · {role.name}</h3>
            <p className="role-desc" data-testid="comment-role-desc">{role.description}</p>
            <details>
              <summary>提示词脚本（{role.prompts.length} 条）</summary>
              <ul className="prompt-list">
                {role.prompts.map(([t, label]) => (
                  <li key={t}>
                    {formatTime(t)} {label}
                  </li>
                ))}
              </ul>
            </details>
          </section>
        </div>
      </div>
    </div>
  );
}
