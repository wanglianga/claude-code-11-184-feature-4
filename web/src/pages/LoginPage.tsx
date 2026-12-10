import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../App';

export default function LoginPage() {
  const { login } = useAuth();
  const nav = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const user = await login(username, password);
      nav(user.role === 'actor' ? '/actor' : '/judge');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page login-page">
      <form className="login-form" onSubmit={submit}>
        <h2>登录评阅台</h2>
        <label>
          用户名
          <input
            data-testid="login-username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
          />
        </label>
        <label>
          密码
          <input
            data-testid="login-password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="btn btn-primary" data-testid="login-submit" disabled={busy}>
          {busy ? '登录中…' : '登录'}
        </button>
        <p className="muted">
          测试账号：演员 actor1/actor1、actor2/actor2，同名演员 actor3/actor3、actor4/actor4（均名林知秋）；
          评委 judge1/judge1、judge2/judge2
        </p>
      </form>
    </div>
  );
}
