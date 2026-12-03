import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Card, Button, SectionHeader } from '../ui';

function msRemaining(expiresAt) {
  return Math.max(0, new Date(expiresAt).getTime() - Date.now());
}

function fmtRemaining(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export default function PairExtensionDevicePanel() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pairing, setPairing] = useState(null); // { pairingCode, expiresAt }
  const [remainingMs, setRemainingMs] = useState(0);

  useEffect(() => {
    if (!pairing) return;
    setRemainingMs(msRemaining(pairing.expiresAt));
    const interval = setInterval(() => setRemainingMs(msRemaining(pairing.expiresAt)), 1000);
    return () => clearInterval(interval);
  }, [pairing]);

  async function generate() {
    setBusy(true);
    setError('');
    try {
      const res = await api.generateDevicePairingCode();
      setPairing({ pairingCode: res.pairingCode, expiresAt: res.expiresAt });
    } catch (err) {
      setError(err.data?.message || 'Could not generate a pairing code.');
      setPairing(null);
    } finally {
      setBusy(false);
    }
  }

  const expired = pairing && remainingMs <= 0;

  return (
    <div>
      <SectionHeader>PAIR THE CALL INTELLIGENCE EXTENSION</SectionHeader>
      <div style={s.helpText}>
        Install the EvenFlow Call Intelligence Chrome extension, then generate a one-time code here and enter it in the extension's popup to pair this browser to your account. Call Intelligence only works once your agency has been approved for it — if pairing isn't available yet, that's why.
      </div>

      <Card style={{ maxWidth: 480 }}>
        {!pairing || expired ? (
          <div>
            {expired && <div style={s.expiredMsg}>That code expired. Generate a new one.</div>}
            <Button variant="primary" disabled={busy} onClick={generate}>{busy ? 'Generating…' : 'GENERATE PAIRING CODE'}</Button>
            {error && <div style={s.error}>{error}</div>}
          </div>
        ) : (
          <div>
            <div style={s.codeLabel}>Enter this code in the extension</div>
            <div style={s.code}>{pairing.pairingCode}</div>
            <div style={s.timer}>Expires in {fmtRemaining(remainingMs)}</div>
            <div style={s.instructions}>
              Open the EvenFlow Call Intelligence extension's popup, click "Pair Device," and type in the code above. It's single-use and tied to this specific pairing attempt.
            </div>
            <Button variant="secondary" size="sm" disabled={busy} onClick={generate}>{busy ? 'Generating…' : 'GENERATE A NEW CODE'}</Button>
          </div>
        )}
      </Card>
    </div>
  );
}

const s = {
  helpText: { color: 'var(--text-muted)', fontSize: 12, lineHeight: 1.5, marginBottom: 16, maxWidth: 640 },
  error: { color: 'var(--danger)', fontSize: 12, marginTop: 10 },
  expiredMsg: { color: 'var(--warning)', fontSize: 12, marginBottom: 10 },
  codeLabel: { fontSize: 11, color: 'var(--text-muted)', marginBottom: 8 },
  code: {
    fontFamily: 'var(--font-display)', fontSize: 40, fontWeight: 700, letterSpacing: 6,
    backgroundImage: 'var(--accent-gradient)', WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent',
    marginBottom: 8,
  },
  timer: { fontSize: 12, color: 'var(--text-secondary)', marginBottom: 16 },
  instructions: { fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5, marginBottom: 16 },
};
