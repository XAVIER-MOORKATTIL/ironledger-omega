import { useCallback, useEffect, useState } from 'react';
import { authLogout, authSession, getHealth, getReady, listAccounts, listPeriods } from './api';
import AuthScreen from './components/AuthScreen';
import PasskeyRegisterButton from './components/PasskeyRegisterButton';
import AuditTab from './components/AuditTab';
import ForensicsTab from './components/ForensicsTab';
import IntakeTab from './components/IntakeTab';
import LedgerTab from './components/LedgerTab';
import OverviewTab from './components/OverviewTab';
import AnalyticsTab from './components/AnalyticsTab';
import DsaTab from './components/DsaTab';
import { shortHash } from './money';
import type { Account, AuthSession, HealthzResponse, Period, ReadyzResponse, TabId } from './types';

const NAV_ITEMS: Array<{ id: TabId; label: string }> = [
  { id: 'overview', label: 'Overview & Trial Balance' },
  { id: 'ledger', label: 'Ledger' },
  { id: 'intake', label: 'Intake & Reconcile' },
  { id: 'forensics', label: 'Forensics & Benford' },
  { id: 'audit', label: 'Audit & Outbox' },
  { id: 'analytics', label: 'Analytics & Trap 6' },
  { id: 'dsa', label: 'DSA Kernels & Merkle' },
];

export default function App() {
  const [booting, setBooting] = useState(true);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [activeTab, setActiveTab] = useState<TabId>('overview');

  const [health, setHealth] = useState<HealthzResponse | null>(null);
  const [ready, setReady] = useState<ReadyzResponse | null>(null);
  const [periods, setPeriods] = useState<Period[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);

  const refreshSystem = useCallback(async () => {
    try {
      const [h, r] = await Promise.all([getHealth(), getReady()]);
      setHealth(h);
      setReady(r.data);
    } catch {
      setReady({
        postgres: { ok: false, reason: 'unreachable' },
        mongo: { ok: false, reason: 'unreachable' },
        worker: { ok: false, reason: 'unreachable' },
      });
    }
  }, []);

  const refreshReferenceData = useCallback(async () => {
    try {
      const [pRes, aRes] = await Promise.all([listPeriods(), listAccounts()]);
      setPeriods(pRes.periods);
      setAccounts(aRes.accounts);
      setRefreshTick((t) => t + 1);
    } catch {
      // Session expiration is surfaced on subsequent user calls.
    }
  }, []);

  useEffect(() => {
    let active = true;
    const boot = async () => {
      await refreshSystem();
      try {
        const probe = await authSession();
        if (active) setSession(probe.authenticated ? probe.session : null);
      } catch {
        if (active) setSession(null);
      } finally {
        if (active) setBooting(false);
      }
    };
    void boot();
    return () => {
      active = false;
    };
  }, [refreshSystem]);

  useEffect(() => {
    if (session) {
      void refreshReferenceData();
    } else {
      setPeriods([]);
      setAccounts([]);
    }
  }, [session, refreshReferenceData]);

  const handleLogout = async () => {
    try {
      await authLogout();
    } finally {
      setSession(null);
      setActiveTab('overview');
    }
  };

  if (booting) {
    return (
      <div className="auth-shell">
        <div className="auth-card">
          <p className="muted">Connecting to IronLedger Omega...</p>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <AuthScreen
        ready={ready}
        onRefreshReady={() => void refreshSystem()}
        onAuthenticated={(next) => {
          setSession(next);
          setActiveTab('overview');
        }}
      />
    );
  }

  const allReady = Boolean(ready?.postgres.ok && ready?.mongo.ok && ready?.worker.ok);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand-mark brand-mark-sm">IL</div>
          <div>
            <div className="brand-title">IronLedger Omega</div>
            <div className="brand-sub mono">
              {session.tenantName ?? session.tenantSlug ?? `tenant:${shortHash(session.tenantId)}`}
            </div>
          </div>
        </div>
        <div className="topbar-right">
          <span className={allReady ? 'pill pill-ok' : 'pill pill-err'}>
            {allReady ? 'System Ready' : 'Degraded'}
          </span>
          <span className="pill pill-role">{session.role}</span>
          <span className="user-email">{session.email}</span>
          <PasskeyRegisterButton />
            <button type="button" className="btn btn-topbar" onClick={() => void handleLogout()}>
            Sign Out
          </button>
        </div>
      </header>

      <nav className="subnav" aria-label="Primary sections">
        <div className="subnav-inner">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={activeTab === item.id ? 'nav-tab active' : 'nav-tab'}
              onClick={() => setActiveTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </nav>

      <main className="main-content">
        {activeTab === 'overview' && (
          <OverviewTab
            health={health}
            ready={ready}
            periodCount={periods.length}
            accountCount={accounts.length}
            onRefreshSystem={() => void refreshSystem()}
            onNavigate={setActiveTab}
            refreshTick={refreshTick}
          />
        )}
        {activeTab === 'ledger' && (
          <LedgerTab
            role={session.role}
            periods={periods}
            accounts={accounts}
            onDataChanged={() => void refreshReferenceData()}
          />
        )}
        {activeTab === 'intake' && (
          <IntakeTab role={session.role} accounts={accounts} />
        )}
        {activeTab === 'forensics' && (
          <ForensicsTab accounts={accounts} />
        )}
        {activeTab === 'audit' && (
          <AuditTab role={session.role} />
        )}
        {activeTab === 'analytics' && (
          <AnalyticsTab />
        )}
        {activeTab === 'dsa' && (
          <DsaTab />
        )}
      </main>
    </div>
  );
}