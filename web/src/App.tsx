import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { Link, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { api, type User } from './api';
import ActorPage from './pages/ActorPage';
import CommentPage from './pages/CommentPage';
import FeedbackAdminPage from './pages/FeedbackAdminPage';
import FeedbackMyPage from './pages/FeedbackMyPage';
import JudgePage from './pages/JudgePage';
import LoginPage from './pages/LoginPage';
import PlayPage from './pages/PlayPage';
import ReviewPage from './pages/ReviewPage';

interface AuthCtx {
  user: User | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<User>;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthCtx>(null as never);
export const useAuth = () => useContext(Ctx);

function Shell({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const nav = useNavigate();
  return (
    <div className="shell">
      <header className="topbar">
        <Link to="/" className="brand">试镜评阅台</Link>
        <span className="topbar-right">
          {user && (
            <>
              <span className="who" data-testid="whoami">
                {user.displayName}（{user.role === 'actor' ? '演员' : '评委'}）
              </span>
              <button
                className="btn btn-ghost"
                onClick={async () => {
                  await logout();
                  nav('/login');
                }}
              >
                退出登录
              </button>
            </>
          )}
        </span>
      </header>
      <main>{children}</main>
    </div>
  );
}

function Home() {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  return <Navigate to={user.role === 'actor' ? '/actor' : '/judge'} replace />;
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .get('/api/auth/me')
      .then((d) => setUser(d.user))
      .finally(() => setLoading(false));
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    const d = await api.post('/api/auth/login', { username, password });
    setUser(d.user);
    return d.user as User;
  }, []);

  const logout = useCallback(async () => {
    await api.post('/api/auth/logout');
    setUser(null);
  }, []);

  if (loading) return <div className="loading">加载中…</div>;

  return (
    <Ctx.Provider value={{ user, loading, login, logout }}>
      <Shell>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/actor" element={<ActorPage />} />
          <Route path="/judge" element={<JudgePage />} />
          <Route path="/review/:id" element={<ReviewPage />} />
          <Route path="/comments/:id" element={<CommentPage />} />
          <Route path="/feedback" element={<FeedbackAdminPage />} />
          <Route path="/my-feedback" element={<FeedbackMyPage />} />
          <Route path="/play/:submissionId" element={<PlayPage />} />
        </Routes>
      </Shell>
    </Ctx.Provider>
  );
}
