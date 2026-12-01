import { useEffect, useState } from "react";
import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
} from "react-router-dom";

import Dashboard from "./pages/Dashboard";
import History from "./pages/History";
import "./App.css";

const API_BASE =  import.meta.env.VITE_API_BASE_URL ||  "http://localhost:5000";

function App() {
  const [authenticated, setAuthenticated] = useState(false);
  const [checking, setChecking] = useState(true);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);

  // Check existing login session
  useEffect(() => {
    fetch(`${API_BASE}/auth/me`, {
      credentials: "include",
    })
      .then((res) => {
        if (!res.ok) return false;
        return res.json();
      })
      .then((data) => {
        setAuthenticated(data?.authenticated === true);
      })
      .catch(() => {
        setAuthenticated(false);
      })
      .finally(() => {
        setChecking(false);
      });
  }, []);

  // Login
  const handleLogin = async (e) => {
    e.preventDefault();

    setError("");
    setLoggingIn(true);

    try {
      const response = await fetch(`${API_BASE}/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        credentials: "include",
        body: JSON.stringify({ password }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || "Incorrect password.");
      }

      setAuthenticated(true);
      setPassword("");
    } catch (err) {
      setError(err.message || "Login failed. Please try again.");
    } finally {
      setLoggingIn(false);
    }
  };

  // Logout
  const handleLogout = async () => {
    try {
      await fetch(`${API_BASE}/auth/logout`, {
        method: "POST",
        credentials: "include",
      });
    } finally {
      setAuthenticated(false);
      setPassword("");
    }
  };

  if (checking) {
    return <div className="auth-loading">Checking access...</div>;
  }

  if (!authenticated) {
    return (
      <div className="auth-container">
        <form className="auth-card" onSubmit={handleLogin}>
          <div className="auth-icon">🔐</div>

          <h1>Daily Status Reporter</h1>
          <p>Enter your password to continue</p>

          <input
            type="password"
            placeholder="Enter password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
          />

          {error && <div className="auth-error">{error}</div>}

          <button type="submit" disabled={loggingIn}>
            {loggingIn ? "Verifying..." : "Unlock Application"}
          </button>
        </form>
      </div>
    );
  }

  return (
    <BrowserRouter>
      <div className="authenticated-app">
        <button
          className="logout-button"
          onClick={handleLogout}
          type="button"
        >
          Logout
        </button>

        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/history" element={<History />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </div>
    </BrowserRouter>
  );
}

export default App;
