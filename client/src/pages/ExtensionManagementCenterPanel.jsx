import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Card, Badge, Button, SectionHeader, EmptyState } from '../ui';

// Mirrors CallIntelligenceAdminPanel.jsx's CAPABILITIES — read-only here,
// since granting/revoking a capability stays Platform-Owner-only.
const CAPABILITIES = [
  { key: 'extensionInstallEnabled', label: 'Extension install' },
  { key: 'devicePairingEnabled', label: 'Device pairing' },
  { key: 'temporaryCaptureEnabled', label: 'Temporary capture' },
  { key: 'transcriptionEnabled', label: 'Transcription' },
  { key: 'postCallAnalysisEnabled', label: 'Post-call analysis' },
  { key: 'realTimeCoachingEnabled', label: 'Real-time coaching' },
  { key: 'sanitizedExportEnabled', label: 'Sanitized export' },
  { key: 'trainingExampleEnabled', label: 'Training example creation' },
];

function authStatusTone(status) {
  if (status === 'APPROVED') return 'accent';
  if (status === 'PENDING_REVIEW') return 'warning';
  if (status === 'DISABLED') return 'neutral';
  return 'danger'; // SUSPENDED, RESTRICTED_BY_*, EXPIRED, REVOKED
}

function eligibilityTone(status) {
  if (status === 'ELIGIBLE') return 'accent';
  if (status === 'PENDING_ONBOARDING' || !status) return 'warning';
  if (status === 'DISABLED') return 'neutral';
  return 'danger'; // SUSPENDED, RESTRICTED, REVOKED
}

function deviceStatusTone(status) {
  if (status === 'ACTIVE') return 'accent';
  if (status === 'PENDING_PAIRING') return 'warning';
  return 'danger'; // REVOKED, EXPIRED
}

function fmt(dt) {
  return dt ? new Date(dt).toLocaleString() : '—';
}

const PLATFORM_LOCKED = new Set(['SUSPENDED', 'RESTRICTED', 'REVOKED']);

const EMPTY_REQUEST_FORM = { reason: '', companyAffiliation: '', carrierAffiliation: '', intendedUse: '', complianceContact: '', policiesReviewed: false };

export default function ExtensionManagementCenterPanel() {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [status, setStatus] = useState(null);

  const [requestForm, setRequestForm] = useState(EMPTY_REQUEST_FORM);
  const [requestBusy, setRequestBusy] = useState(false);
  const [requestMsg, setRequestMsg] = useState('');

  const [producerDrafts, setProducerDrafts] = useState({});
  const [producerBusyId, setProducerBusyId] = useState(null);
  const [producerMsg, setProducerMsg] = useState('');
  const [remindBusyId, setRemindBusyId] = useState(null);
  const [deviceBusyId, setDeviceBusyId] = useState(null);

  useEffect(() => {
    load();
  }, []);

  async function load() {
    setLoadError('');
    try {
      const res = await api.callIntelligenceAgencyStatus();
      setStatus(res);
      const drafts = {};
      for (const r of res.roster) drafts[r.userId] = { status: r.eligibility?.status || 'PENDING_ONBOARDING', reason: '' };
      setProducerDrafts(drafts);
    } catch (err) {
      setLoadError(err.data?.message || 'Could not load Call Intelligence.');
    } finally {
      setLoading(false);
    }
  }

  async function submitRequest(e) {
    e.preventDefault();
    if (!requestForm.reason.trim() || !requestForm.policiesReviewed) {
      setRequestMsg('A reason and confirming you\'ve reviewed the policies are both required.');
      return;
    }
    setRequestBusy(true);
    setRequestMsg('');
    try {
      await api.submitCallIntelligenceAccessRequest({
        reason: requestForm.reason.trim(),
        companyAffiliation: requestForm.companyAffiliation.trim() || null,
        carrierAffiliation: requestForm.carrierAffiliation.trim() || null,
        intendedUse: requestForm.intendedUse.trim() || null,
        complianceContact: requestForm.complianceContact.trim() || null,
        policiesReviewed: true,
      });
      setRequestForm(EMPTY_REQUEST_FORM);
      await load();
    } catch (err) {
      setRequestMsg(err.data?.message || 'Could not submit that request.');
    } finally {
      setRequestBusy(false);
    }
  }

  async function saveProducer(userId) {
    const draft = producerDrafts[userId];
    if (!draft) return;
    setProducerBusyId(userId);
    setProducerMsg('');
    try {
      await api.updateCallIntelligenceAgencyProducer(userId, { status: draft.status, reason: draft.reason.trim() || null });
      await load();
    } catch (err) {
      setProducerMsg(err.data?.message || 'Could not update that producer.');
    } finally {
      setProducerBusyId(null);
    }
  }

  async function remind(userId) {
    setRemindBusyId(userId);
    setProducerMsg('');
    try {
      await api.remindCallIntelligenceProducer(userId);
      setProducerMsg('Reminder sent.');
    } catch (err) {
      setProducerMsg(err.data?.message || 'Could not send that reminder.');
    } finally {
      setRemindBusyId(null);
    }
  }

  async function revoke(deviceId) {
    setDeviceBusyId(deviceId);
    setProducerMsg('');
    try {
      await api.revokeCallIntelligenceAgencyDevice(deviceId);
      await load();
    } catch (err) {
      setProducerMsg(err.data?.message || 'Could not revoke that device.');
    } finally {
      setDeviceBusyId(null);
    }
  }

  if (loading) return <div>Loading…</div>;
  if (loadError) {
    return <div style={s.loadErrorBox}>{loadError}<Button variant="secondary" size="sm" onClick={load}>RETRY</Button></div>;
  }

  const pendingRequest = status.accessRequests.find((r) => r.status === 'PENDING');
  const restrictingPolicies = [...status.companyPolicies, ...status.carrierPolicies];

  return (
    <div>
      <SectionHeader>CALL INTELLIGENCE — EXTENSION MANAGEMENT CENTER</SectionHeader>
      <div style={s.helpText}>
        Call Intelligence is deny-by-default: your agency only gets real capture, transcription, or coaching once a Platform Owner has explicitly approved it here. This page shows exactly what's been granted so far and lets you manage your own producers and their paired devices within it.
      </div>

      {!status.globalEnabled && (
        <Card style={{ ...s.bannerCard, marginBottom: 16 }}>
          <div style={s.settingsLabel}>Call Intelligence is currently disabled platform-wide.</div>
          <div style={s.settingsSub}>No agency can capture or analyze calls right now, regardless of its own authorization.</div>
        </Card>
      )}

      <Card style={{ marginBottom: 16 }}>
        <div style={s.modalHeaderRow}>
          <div style={s.sectionTitle}>YOUR AUTHORIZATION</div>
          <Badge tone={authStatusTone(status.authorization.status)}>{status.authorization.status}</Badge>
        </div>
        <div style={s.twoCol}>
          <div style={s.settingsSub}>Effective: {fmt(status.authorization.effectiveAt)}</div>
          <div style={s.settingsSub}>Expires: {fmt(status.authorization.expiresAt)}</div>
        </div>
        <div style={s.capGrid}>
          {CAPABILITIES.map((c) => (
            <Badge key={c.key} tone={status.authorization[c.key] ? 'accent' : 'neutral'}>{c.label}: {status.authorization[c.key] ? 'ON' : 'OFF'}</Badge>
          ))}
        </div>
      </Card>

      {restrictingPolicies.length > 0 && (
        <Card style={{ marginBottom: 16 }}>
          <div style={s.sectionTitle}>RECORDING POLICIES THAT APPLY TO YOU</div>
          {restrictingPolicies.map((p) => (
            <div key={p.id} style={s.historyRow}>
              <div style={s.rowTitle}>{p.companyName || p.carrierName}</div>
              <span style={s.subLine}>{(p.restrictedCapabilities || []).join(', ')}</span>
            </div>
          ))}
        </Card>
      )}

      <Card style={{ marginBottom: 16 }}>
        <div style={s.sectionTitle}>ACCESS</div>
        {status.authorization.status === 'APPROVED' ? (
          <div style={s.settingsSub}>Your agency is already APPROVED — any further changes to its capabilities are made by the platform.</div>
        ) : pendingRequest ? (
          <div style={s.settingsSub}>A request submitted {fmt(pendingRequest.createdAt)} is pending Platform Owner review.</div>
        ) : !status.accessRequestsOpen ? (
          <div style={s.settingsSub}>The platform isn't accepting new access requests right now.</div>
        ) : (
          <form onSubmit={submitRequest} style={s.form}>
            <label style={s.fieldLabel}>
              Why do you want Call Intelligence?
              <textarea style={{ ...s.input, minHeight: 60 }} value={requestForm.reason} onChange={(e) => setRequestForm({ ...requestForm, reason: e.target.value })} />
            </label>
            <div style={s.twoCol}>
              <label style={s.fieldLabel}>
                Insurance company affiliation
                <input style={s.input} value={requestForm.companyAffiliation} onChange={(e) => setRequestForm({ ...requestForm, companyAffiliation: e.target.value })} />
              </label>
              <label style={s.fieldLabel}>
                Carrier affiliation
                <input style={s.input} value={requestForm.carrierAffiliation} onChange={(e) => setRequestForm({ ...requestForm, carrierAffiliation: e.target.value })} />
              </label>
            </div>
            <label style={s.fieldLabel}>
              Intended use
              <textarea style={{ ...s.input, minHeight: 50 }} value={requestForm.intendedUse} onChange={(e) => setRequestForm({ ...requestForm, intendedUse: e.target.value })} />
            </label>
            <label style={s.fieldLabel}>
              Compliance contact
              <input style={s.input} value={requestForm.complianceContact} onChange={(e) => setRequestForm({ ...requestForm, complianceContact: e.target.value })} />
            </label>
            <label style={s.roleChip}>
              <input type="checkbox" checked={requestForm.policiesReviewed} onChange={(e) => setRequestForm({ ...requestForm, policiesReviewed: e.target.checked })} />
              I've reviewed the recording policies that apply to this agency.
            </label>
            {requestMsg && <div style={s.error}>{requestMsg}</div>}
            <div>
              <Button variant="primary" type="submit" disabled={requestBusy}>{requestBusy ? 'Submitting…' : 'REQUEST ACCESS'}</Button>
            </div>
          </form>
        )}

        {status.accessRequests.length > 0 && (
          <div style={{ marginTop: 16 }}>
            <div style={s.sectionTitle}>REQUEST HISTORY</div>
            {status.accessRequests.map((r) => (
              <div key={r.id} style={s.historyRow}>
                <Badge tone={r.status === 'PENDING' ? 'warning' : r.status === 'APPROVED' ? 'accent' : 'danger'}>{r.status}</Badge>
                <span style={s.subLine}>{fmt(r.createdAt)}</span>
                {r.decisionNote && <span style={s.subLine}>{r.decisionNote}</span>}
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card style={s.tableCard}>
        <div style={{ padding: '16px 16px 0' }}>
          <div style={s.sectionTitle}>PRODUCERS</div>
        </div>
        {producerMsg && <div style={{ ...s.statusMsg, padding: '0 16px' }}>{producerMsg}</div>}
        {status.roster.length === 0 ? (
          <EmptyState title="No active producers" description="Producers will show up here once your roster has active producers." />
        ) : (
          status.roster.map((r) => {
            const eligibilityStatus = r.eligibility?.status || 'PENDING_ONBOARDING';
            const locked = PLATFORM_LOCKED.has(eligibilityStatus);
            const draft = producerDrafts[r.userId] || { status: eligibilityStatus, reason: '' };
            const activeDevice = r.devices.find((d) => d.status === 'ACTIVE');
            return (
              <div key={r.userId} style={s.row}>
                <div style={{ flex: 1 }}>
                  <div style={s.rowTitle}>{r.firstName} {r.lastName}</div>
                  <div style={s.rowMeta}>
                    <Badge tone={eligibilityTone(eligibilityStatus)}>{eligibilityStatus}</Badge>
                    {r.devices.length === 0 ? (
                      <span style={s.subLine}>No device paired</span>
                    ) : (
                      r.devices.map((d) => (
                        <Badge key={d.id} tone={deviceStatusTone(d.status)}>{d.status}</Badge>
                      ))
                    )}
                  </div>
                  {locked && <div style={s.subLine}>Set to {eligibilityStatus} by the platform — can't be changed here.</div>}
                </div>
                <div style={s.producerActions}>
                  {!locked && (
                    <>
                      <select style={s.input} value={draft.status} onChange={(e) => setProducerDrafts({ ...producerDrafts, [r.userId]: { ...draft, status: e.target.value } })}>
                        <option value="ELIGIBLE">ELIGIBLE</option>
                        <option value="DISABLED">DISABLED</option>
                      </select>
                      <Button variant="ghost" size="sm" disabled={producerBusyId === r.userId} onClick={() => saveProducer(r.userId)}>SAVE</Button>
                    </>
                  )}
                  {!activeDevice && (
                    <Button variant="secondary" size="sm" disabled={remindBusyId === r.userId} onClick={() => remind(r.userId)}>REMIND</Button>
                  )}
                  {r.devices.filter((d) => d.status === 'ACTIVE' || d.status === 'PENDING_PAIRING').map((d) => (
                    <Button key={d.id} variant="danger" size="sm" disabled={deviceBusyId === d.id} onClick={() => revoke(d.id)}>REVOKE DEVICE</Button>
                  ))}
                </div>
              </div>
            );
          })
        )}
      </Card>
    </div>
  );
}

const s = {
  loadErrorBox: { background: 'var(--danger-soft)', border: '1px solid rgba(255, 77, 94, 0.4)', color: 'var(--danger)', padding: 16, borderRadius: 8, fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  helpText: { color: 'var(--text-muted)', fontSize: 12, lineHeight: 1.5, marginBottom: 16, maxWidth: 760 },
  bannerCard: { border: '1px solid rgba(255, 184, 77, 0.4)', background: 'var(--warning-soft)' },
  sectionTitle: { fontSize: 12, fontWeight: 700, letterSpacing: 1.5, color: 'var(--text-secondary)', marginBottom: 8 },
  settingsLabel: { fontWeight: 700, fontSize: 13, color: 'var(--text-primary)' },
  settingsSub: { fontSize: 11, color: 'var(--text-muted)', marginTop: 2 },
  modalHeaderRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  twoCol: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 },
  capGrid: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  fieldLabel: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--text-muted)', marginTop: 10 },
  input: { padding: '10px 12px', background: 'var(--bg-sunken)', border: '1px solid var(--border-strong)', borderRadius: 6, color: 'var(--text-primary)' },
  form: { display: 'flex', flexDirection: 'column', gap: 2 },
  roleChip: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--text-primary)', cursor: 'pointer', marginTop: 12 },
  error: { color: 'var(--danger)', fontSize: 12, marginTop: 8 },
  statusMsg: { color: 'var(--text-secondary)', fontSize: 12, marginTop: 8, marginBottom: 8 },
  tableCard: { padding: 0, overflow: 'hidden' },
  row: { display: 'flex', alignItems: 'flex-start', gap: 12, padding: '14px 16px', borderBottom: '1px solid var(--border-hairline)', flexWrap: 'wrap' },
  rowTitle: { fontWeight: 700, fontSize: 13, color: 'var(--text-primary)', marginBottom: 4 },
  rowMeta: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  subLine: { color: 'var(--text-muted)', fontSize: 10 },
  producerActions: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  historyRow: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '8px 16px', borderBottom: '1px solid var(--border-hairline)', fontSize: 12 },
};
