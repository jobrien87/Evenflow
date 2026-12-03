import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Card, Badge, Button, SectionHeader, EmptyState, StatTile } from '../ui';

function fmt(dt) {
  return dt ? new Date(dt).toLocaleString() : '—';
}

function auditStatusTone(status) {
  if (status === 'VERIFIED') return 'accent';
  if (status === 'PENDING') return 'warning';
  return 'danger'; // FAILED
}

const TABS = [
  { key: 'overview', label: 'OVERVIEW' },
  { key: 'holds', label: 'PRIVACY HOLDS' },
  { key: 'audits', label: 'DESTRUCTION AUDITS' },
];

export default function PrivacyDestructionDashboardPanel() {
  const [tab, setTab] = useState('overview');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [summary, setSummary] = useState(null);

  const [holds, setHolds] = useState([]);
  const [holdsLoaded, setHoldsLoaded] = useState(false);
  const [holdBusyId, setHoldBusyId] = useState(null);

  const [audits, setAudits] = useState([]);
  const [auditsLoaded, setAuditsLoaded] = useState(false);
  const [auditStatusFilter, setAuditStatusFilter] = useState('');
  const [auditBusyId, setAuditBusyId] = useState(null);

  const [actionMsg, setActionMsg] = useState('');

  useEffect(() => {
    loadSummary();
  }, []);

  useEffect(() => {
    if (tab === 'holds') loadHolds();
    if (tab === 'audits') loadAudits();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, auditStatusFilter]);

  async function loadSummary() {
    setLoadError('');
    try {
      const res = await api.privacySummary();
      setSummary(res.summary);
    } catch (err) {
      setLoadError(err.data?.message || 'Could not load the privacy & destruction summary.');
    } finally {
      setLoading(false);
    }
  }

  async function loadHolds() {
    try {
      const res = await api.privacyHolds();
      setHolds(res.holds);
      setHoldsLoaded(true);
    } catch (err) {
      setActionMsg(err.data?.message || 'Could not load privacy holds.');
    }
  }

  async function loadAudits() {
    try {
      const qs = auditStatusFilter ? `?status=${auditStatusFilter}` : '';
      const res = await api.privacyDestructionAudits(qs);
      setAudits(res.audits);
      setAuditsLoaded(true);
    } catch (err) {
      setActionMsg(err.data?.message || 'Could not load destruction audits.');
    }
  }

  async function forceDestroy(callId) {
    setHoldBusyId(callId);
    setActionMsg('');
    try {
      await api.forceDestroyCall(callId);
      await Promise.all([loadHolds(), loadSummary()]);
    } catch (err) {
      setActionMsg(err.data?.message || 'Could not force-destroy that call.');
    } finally {
      setHoldBusyId(null);
    }
  }

  async function retryAudit(auditId) {
    setAuditBusyId(auditId);
    setActionMsg('');
    try {
      await api.retryDestructionAudit(auditId);
      await Promise.all([loadAudits(), loadSummary()]);
    } catch (err) {
      setActionMsg(err.data?.message || 'Could not retry that destruction.');
    } finally {
      setAuditBusyId(null);
    }
  }

  if (loading) return <div>Loading…</div>;
  if (loadError) {
    return <div style={s.loadErrorBox}>{loadError}<Button variant="secondary" size="sm" onClick={loadSummary}>RETRY</Button></div>;
  }

  return (
    <div>
      <SectionHeader>PRIVACY & DESTRUCTION</SectionHeader>
      <div style={s.helpText}>
        Every call recording and transcript is permanently destroyed once scoring completes, tracked and verified here rather than just logged on a best-effort basis. A call that fails independent privacy validation is held, never analyzed, and destroyed on a hard deadline with no retention exception.
      </div>

      <div style={s.tabRow}>
        {TABS.map((t) => (
          <button key={t.key} type="button" style={{ ...s.tabBtn, ...(tab === t.key ? s.tabBtnActive : {}) }} onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </div>

      {actionMsg && <div style={s.statusMsg}>{actionMsg}</div>}

      {tab === 'overview' && summary && (
        <div>
          <div style={s.statRow}>
            <StatTile label="PENDING DESTRUCTIONS" value={summary.pendingDestructions} tone="lime" />
            <StatTile label="FAILED DESTRUCTIONS" value={summary.failedDestructions} tone={summary.failedDestructions > 0 ? 'danger' : 'grey'} />
            <StatTile label="VERIFIED (30D)" value={summary.verifiedLast30Days} tone="green" />
            <StatTile label="PRIVACY HOLDS" value={summary.privacyHoldsCount} tone={summary.privacyHoldsCount > 0 ? 'danger' : 'grey'} />
            <StatTile label="OVERDUE HOLDS" value={summary.overduePrivacyHolds} tone={summary.overduePrivacyHolds > 0 ? 'danger' : 'grey'} />
            <StatTile label="OVERDUE FAILED CALLS" value={summary.overdueFailedCalls} tone={summary.overdueFailedCalls > 0 ? 'danger' : 'grey'} />
          </div>

          <Card style={{ marginTop: 20 }}>
            <div style={s.sectionTitle}>VALIDATION FAILURE RATE (LAST 30 DAYS)</div>
            <div style={s.settingsSub}>
              {summary.validatedLast30DaysCount === 0
                ? 'No calls have gone through independent privacy validation in the last 30 days.'
                : `${(summary.validationFailureRate30d * 100).toFixed(1)}% of ${summary.validatedLast30DaysCount} validated calls had PII still present and were held rather than analyzed.`}
            </div>
            <div style={{ ...s.sectionTitle, marginTop: 20 }}>HARD DEADLINES</div>
            <div style={s.settingsSub}>A PRIVACY_HOLD call is force-destroyed after {summary.privacyHoldMaxHours} hours. A FAILED call still holding real data is force-destroyed after {summary.failedCallMaxRetentionHours} hours, regardless of whether it was ever retried.</div>
          </Card>
        </div>
      )}

      {tab === 'holds' && (
        !holdsLoaded ? <div>Loading…</div> : holds.length === 0 ? (
          <EmptyState title="No calls are currently held" description="A call only lands here when independent privacy validation finds something still present after redaction." />
        ) : (
          <Card style={s.tableCard}>
            {holds.map((h) => (
              <div key={h.id} style={s.row}>
                <div style={{ flex: 1 }}>
                  <div style={s.rowTitle}>{h.agency?.name || 'Unknown agency'} — {h.filename}</div>
                  <div style={s.rowBody}>
                    {(h.privacyValidationFindings || []).map((f, i) => (
                      <div key={i}>{f.category}: {f.excerpt}</div>
                    ))}
                  </div>
                  <div style={s.rowMeta}>
                    <Badge tone={h.overdue ? 'danger' : 'warning'}>{h.overdue ? 'OVERDUE' : 'HELD'}</Badge>
                    <span style={s.subLine}>Validated {fmt(h.privacyValidatedAt)}</span>
                    <span style={s.subLine}>Contextual redaction applied: {h.contextualRedactionApplied ? 'Yes' : 'No'}</span>
                  </div>
                </div>
                <Button variant="danger" size="sm" disabled={holdBusyId === h.id} onClick={() => forceDestroy(h.id)}>FORCE-DESTROY</Button>
              </div>
            ))}
          </Card>
        )
      )}

      {tab === 'audits' && (
        <div>
          <div style={s.filterRow}>
            <select style={s.input} value={auditStatusFilter} onChange={(e) => setAuditStatusFilter(e.target.value)}>
              <option value="">All statuses</option>
              <option value="PENDING">Pending</option>
              <option value="FAILED">Failed</option>
              <option value="VERIFIED">Verified</option>
            </select>
          </div>
          {!auditsLoaded ? <div>Loading…</div> : audits.length === 0 ? (
            <EmptyState title="No destruction audits match" description="Try a different status filter." />
          ) : (
            <Card style={s.tableCard}>
              {audits.map((a) => (
                <div key={a.id} style={s.row}>
                  <div style={{ flex: 1 }}>
                    <div style={s.rowTitle}>{a.call?.agency?.name || 'Unknown agency'} — {a.call?.filename} ({a.targetType})</div>
                    <div style={s.rowMeta}>
                      <Badge tone={auditStatusTone(a.status)}>{a.status}</Badge>
                      <span style={s.subLine}>Attempts: {a.attempts}</span>
                      <span style={s.subLine}>Updated {fmt(a.updatedAt)}</span>
                      {a.verifiedAt && <span style={s.subLine}>Verified {fmt(a.verifiedAt)}</span>}
                    </div>
                    {a.lastError && <div style={s.errorLine}>{a.lastError}</div>}
                  </div>
                  {a.status !== 'VERIFIED' && (
                    <Button variant="secondary" size="sm" disabled={auditBusyId === a.id} onClick={() => retryAudit(a.id)}>RETRY</Button>
                  )}
                </div>
              ))}
            </Card>
          )}
        </div>
      )}
    </div>
  );
}

const s = {
  loadErrorBox: { background: 'var(--danger-soft)', border: '1px solid rgba(255, 77, 94, 0.4)', color: 'var(--danger)', padding: 16, borderRadius: 8, fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  helpText: { color: 'var(--text-muted)', fontSize: 12, lineHeight: 1.5, marginBottom: 16, maxWidth: 760 },
  tabRow: { display: 'flex', gap: 8, marginBottom: 20, flexWrap: 'wrap' },
  tabBtn: { padding: '8px 16px', borderRadius: 999, border: '1px solid var(--border-strong)', background: 'transparent', color: 'var(--text-secondary)', fontSize: 12, fontWeight: 700, letterSpacing: 0.5, cursor: 'pointer' },
  tabBtnActive: { background: 'var(--accent-gradient)', color: 'var(--accent-on)', border: 'none' },
  statRow: { display: 'flex', gap: 12, flexWrap: 'wrap' },
  sectionTitle: { fontSize: 12, fontWeight: 700, letterSpacing: 1.5, color: 'var(--text-secondary)', marginBottom: 8 },
  settingsSub: { fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 },
  statusMsg: { color: 'var(--text-secondary)', fontSize: 12, marginBottom: 12 },
  filterRow: { display: 'flex', gap: 8, marginBottom: 16 },
  input: { padding: '10px 12px', background: 'var(--bg-sunken)', border: '1px solid var(--border-strong)', borderRadius: 6, color: 'var(--text-primary)' },
  tableCard: { padding: 0, overflow: 'hidden' },
  row: { display: 'flex', alignItems: 'flex-start', gap: 12, padding: '14px 16px', borderBottom: '1px solid var(--border-hairline)', flexWrap: 'wrap' },
  rowTitle: { fontWeight: 700, fontSize: 13, color: 'var(--text-primary)', marginBottom: 4 },
  rowBody: { fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.4, marginBottom: 6 },
  rowMeta: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  subLine: { color: 'var(--text-muted)', fontSize: 10 },
  errorLine: { color: 'var(--danger)', fontSize: 11, marginTop: 4 },
};
