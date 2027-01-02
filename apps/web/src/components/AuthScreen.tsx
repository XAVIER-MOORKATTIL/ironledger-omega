import { useState, type FormEvent } from 'react';
import { startAuthentication } from '@simplewebauthn/browser';
import { authLogin, authMe, authRegister, errorMessage, passkeyLoginOptions, passkeyLoginVerify } from '../api';
import type { AuthSession, ReadyzResponse } from '../types';

interface AuthScreenProps {
  ready: ReadyzResponse | null;
  onRefreshReady: () => void;
  onAuthenticated: (session: AuthSession) => void;
}

export default function AuthScreen({ ready, onRefreshReady, onAuthenticated }: AuthScreenProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [tenantSlug, setTenantSlug] = useState('');
  const [tenantName, setTenantName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handlePasskeyLogin = async () => {
    setError(null);
    const slug = tenantSlug.trim().toLowerCase();
    const emailAddr = email.trim().toLowerCase();
    if (!slug || !emailAddr) {
      setError('Enter tenant slug and email to sign in with a passkey.');
      return;
    }
    setBusy(true);
    try {
      const { options, challengeId } = await passkeyLoginOptions({ tenantSlug: slug, email: emailAddr });
      const credential = await startAuthentication({
        optionsJSON: options as Parameters<typeof startAuthentication>[0]['optionsJSON'],
      });
      await passkeyLoginVerify({ challengeId, credential });
      const session = await authMe();
      onAuthenticated(session);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const slug = tenantSlug.trim().toLowerCase();
      const emailAddr = email.trim().toLowerCase();
      const res =
        mode === 'login'
          ? await authLogin({ tenantSlug: slug, email: emailAddr, password })
          : await authRegister({ tenantSlug: slug, tenantName: tenantName.trim(), email: emailAddr, password });
      onAuthenticated({
        tenantId: res.tenant.id,
        tenantSlug: res.tenant.slug,
        tenantName: res.tenant.name,
        userId: res.user.id,
        email: res.user.email,
        role: res.user.role,
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <div className="auth-card">
        <div className="auth-brand">
          <div className="brand-mark">IL</div>
          <div>
            <h1>IronLedger Omega</h1>
            <p className="muted">Multi-tenant double-entry ledger &amp; forensic reconciliation</p>
          </div>
        </div>

        <div className="segmented-tabs">
          <button
            type="button"
            className={mode === 'login' ? 'seg-btn active' : 'seg-btn'}
            onClick={() => { setMode('login'); setError(null); }}
          >
            Sign In
          </button>
          <button
            type="button"
            className={mode === 'register' ? 'seg-btn active' : 'seg-btn'}
            onClick={() => { setMode('register'); setError(null); }}
          >
            Create Workspace
          </button>
        </div>

        <form onSubmit={handleSubmit} className="stack-form">
          <label className="field">
            <span>Workspace Slug</span>
            <input
              type="text"
              required
              pattern="[a-z0-9][a-z0-9-]{1,62}[a-z0-9]"
              placeholder="acme-holdings"
              value={tenantSlug}
              onChange={(e) => setTenantSlug(e.target.value)}
              autoComplete="organization"
            />
            <small className="field-hint">3–64 lowercase letters, digits, or hyphens</small>
          </label>

          {mode === 'register' && (
            <label className="field">
              <span>Workspace Name</span>
              <input
                type="text"
                required
                maxLength={160}
                placeholder="Acme Holdings Ltd."
                value={tenantName}
                onChange={(e) => setTenantName(e.target.value)}
              />
            </label>
          )}

          <label className="field">
            <span>Email</span>
            <input
              type="email"
              required
              maxLength={254}
              placeholder="owner@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
            />
          </label>

          <label className="field">
            <span>Password</span>
            <input
              type="password"
              required
              minLength={mode === 'register' ? 12 : 1}
              maxLength={256}
              placeholder={mode === 'register' ? 'At least 12 characters' : 'Your password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
            />
          </label>

          {error && <div className="alert alert-error">{error}</div>}

          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Authenticating...' : mode === 'login' ? 'Sign In' : 'Create Workspace & Sign In'}
          </button>
          {mode === 'login' && (
            <button
              type="button"
              className="btn btn-secondary"
              data-testid="passkey-login-btn"
              disabled={busy}
              onClick={() => void handlePasskeyLogin()}
            >
              Sign in with Passkey
            </button>
          )}
        </form>

        <div className="auth-status-bar">
          <div className="status-pills">
            <span className={ready?.postgres.ok ? 'pill pill-ok' : 'pill pill-err'}>
              Postgres: {ready ? (ready.postgres.ok ? 'OK' : ready.postgres.reason ?? 'Down') : '...'}
            </span>
            <span className={ready?.mongo.ok ? 'pill pill-ok' : 'pill pill-err'}>
              Mongo: {ready ? (ready.mongo.ok ? 'OK' : ready.mongo.reason ?? 'Down') : '...'}
            </span>
            <span className={ready?.worker.ok ? 'pill pill-ok' : 'pill pill-err'}>
              Worker: {ready ? (ready.worker.ok ? 'OK' : ready.worker.reason ?? 'Down') : '...'}
            </span>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onRefreshReady}>
            Recheck
          </button>
        </div>

        <p className="muted tiny-note">
          Sessions use HttpOnly; Secure; SameSite=Strict cookies only. Zero auth tokens are stored in browser storage.
        </p>
      </div>
    </div>
  );
}