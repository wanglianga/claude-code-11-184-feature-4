import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api, type PlayInfo } from '../api';
import Player from '../components/Player';

/**
 * 站内时点链接落地页：/play/:submissionId?t=<sec>。
 * 真正取 HLS 地址前先调 play-info 鉴权——演员只有在"本人当前获准反馈"
 * 里存在指向该原片的获准片段时才会拿到 hlsUrl，否则 403，不触发任何 /media 请求。
 */
export default function PlayPage() {
  const { submissionId = '' } = useParams();
  const [params] = useSearchParams();
  const t = params.get('t') ? Number(params.get('t')) : undefined;
  const [info, setInfo] = useState<PlayInfo | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const qs = Number.isFinite(t) ? `?t=${t}` : '';
    api
      .get(`/api/feedback/play-info/${submissionId}${qs}`)
      .then(setInfo)
      .catch((e) => setError(e.message));
  }, [submissionId, t]);

  if (error) {
    return (
      <div className="page play-page" data-testid="play-page">
        <p className="error" data-testid="play-denied">{error}</p>
        <Link className="link" to="/">返回首页</Link>
      </div>
    );
  }
  if (!info) return <div className="loading">加载中…</div>;

  return (
    <div className="page play-page" data-testid="play-page" data-submission-id={submissionId}>
      <h2>站内回看 · 时点 {Number.isFinite(t) ? `${t!.toFixed(3)}s` : '开头'}</h2>
      <p className="muted" data-testid="play-granted">
        链接经服务端授权后取流，仅可播放与你获准反馈相关的原片。
      </p>
      <Player
        key={submissionId}
        hlsUrl={info.hlsUrl}
        sprites={null}
        durationSec={info.durationSec ?? 0}
        initialTime={info.timeSec || t}
        playerId={submissionId}
      />
    </div>
  );
}
