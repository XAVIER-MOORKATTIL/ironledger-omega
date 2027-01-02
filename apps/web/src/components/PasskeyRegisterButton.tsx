import { useState } from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import { errorMessage, passkeyRegisterOptions, passkeyRegisterVerify } from '../api';

export default function PasskeyRegisterButton() {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const handleRegister = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const { options, challengeId } = await passkeyRegisterOptions();
      const credential = await startRegistration({
        optionsJSON: options as Parameters<typeof startRegistration>[0]['optionsJSON'],
      });
      await passkeyRegisterVerify({ challengeId, credential });
      setStatus({ kind: 'ok', text: 'Passkey registered' });
    } catch (err) {
      setStatus({ kind: 'err', text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
      <button
        type="button"
        className="btn btn-topbar"
        data-testid="passkey-register-btn"
        disabled={busy}
        onClick={() => void handleRegister()}
      >
        {busy ? 'Registering...' : 'Register Passkey'}
      </button>
      {status && (
        <span
          className={status.kind === 'ok' ? 'pill pill-ok' : 'pill pill-err'}
          data-testid="passkey-register-status"
        >
          {status.text}
        </span>
      )}
    </span>
  );
}