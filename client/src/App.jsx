import { BrowserRouter, Routes, Route, Link } from 'react-router-dom';
import { AuthProvider, useAuth } from './hooks/useAuth.jsx';
import Matches from './pages/Matches.jsx';
import MatchCentre from './pages/MatchCentre.jsx';
import Login from './pages/Login.jsx';
import Signup from './pages/Signup.jsx';

function Header() {
  const { user, logout } = useAuth();
  return (
    <header className="topbar">
      <Link to="/" className="brand">
        <span>Krikbuzz</span>
        <span className="brand-badge">Live</span>
      </Link>
      <nav className="nav-actions" aria-label="Account navigation">
        {user ? (
          <>
            <span className="muted">{user.name} ({user.role})</span>
            <button type="button" className="btn" onClick={logout}>
              Log out
            </button>
          </>
        ) : (
          <>
            <Link to="/login" className="btn">Log in</Link>
            <Link to="/signup" className="btn btn-primary">Sign up</Link>
          </>
        )}
      </nav>
    </header>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Header />
        <Routes>
          <Route path="/" element={<Matches />} />
          <Route path="/match/:id" element={<MatchCentre />} />
          <Route path="/login" element={<Login />} />
          <Route path="/signup" element={<Signup />} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  );
}
