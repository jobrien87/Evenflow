import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Card, Badge, Button, SectionHeader, EmptyState, Modal, Toggle, StatTile } from '../ui';

// Mirrors lib/callIntelligenceAuth.js's CAPABILITIES — the 8 independent
// booleans on AgencyCallIntelligenceAuthorization, in the same order the
// gate chain checks them.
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

const AUTH_STATUSES = ['DISABLED', 'PENDING_REVIEW', 'APPROVED', 'SUSPENDED', 'RESTRICTED_BY_COMPANY', 'RESTRICTED_BY_CARRIER', 'EXPIRED', 'REVOKED'];
const PRODUCER_STATUSES = ['ELIGIBLE', 'DISABLED', 'PENDING_ONBOARDING', 'SUSPENDED', 'RESTRICTED', 'REVOKED'];
const RESTRICTION_CAPABILITIES = ['TEMPORARY_CAPTURE', 'THIRD_PARTY_TRANSCRIPTION', 'EXTERNAL_AI_PROCESSING', 'REAL_TIME_COACHING', 'TRANSCRIPT_RETENTION', 'TRANSCRIPT_EXPORT', 'TRAINING_EXAMPLE_CREATION'];

const TABS = [
  { key: 'overview', label: 'OVERVIEW' },
  { key: 'agencies', label: 'AGENCIES' },
  { key: 'policies', label: 'RECORDING POLICIES' },
  { key: 'requests', label: 'ACCESS REQUESTS' },
];

function authStatusTone(status) {
  if (status === 'APPROVED') return 'accent';
  if (status === 'PENDING_REVIEW') return 'warning';
  if (status === 'DISABLED') return 'neutral';
  return 'danger'; // SUSPENDED, RESTRICTED_BY_*, EXPIRED, REVOKED
}

function producerStatusTone(status) {
  if (status === 'ELIGIBLE') return 'accent';
  if (status === 'PENDING_ONBOARDING') return 'warning';
  if (status === 'DISABLED') return 'neutral';
  return 'danger';
}

function deviceStatusTone(status) {
  if (status === 'ACTIVE') return 'accent';
  if (status === 'PENDING_PAIRING') return 'warning';
  return 'danger'; // REVOKED, EXPIRED
}

function fmt(dt) {
  return dt ? new Date(dt).toLocaleString() : '—';
}

function toDatetimeLocal(dt) {
  if (!dt) return '';
  const d = new Date(dt);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDatetimeLocal(val) {
  return val ? new Date(val).toISOString() : null;
}

const EMPTY_POLICY_FORM = { name: '', agencyId: '', restrictedCapabilities: [], policyNotes: '', documentationUrl: '' };

export default function CallIntelligenceAdminPanel() {
  const [tab, setTab] = useState('overview');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [settings, setSettings] = useState(null);
  const [summary, setSummary] = useState(null);
  const [agencies, setAgencies] = useState([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [bulkStatus, setBulkStatus] = useState('SUSPENDED');
  const [bulkReason, setBulkReason] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkMsg, setBulkMsg] = useState('');
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState('');
  const [disabledReasonDraft, setDisabledReasonDraft] = useState('');

  const [detailAgencyId, setDetailAgencyId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [authForm, setAuthForm] = useState(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authMsg, setAuthMsg] = useState('');
  const [producerDrafts, setProducerDrafts] = useState({});
  const [producerBusyId, setProducerBusyId] = useState(null);
  const [deviceBusyId, setDeviceBusyId] = useState(null);

  const [policyKind, setPolicyKind] = useState('company'); // 'company' | 'carrier'
  const [policies, setPolicies] = useState([]);
  const [policiesLoaded, setPoliciesLoaded] = useState(false);
  const [policyForm, setPolicyForm] = useState(EMPTY_POLICY_FORM);
  const [editingPolicyId, setEditingPolicyId] = useState(null);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyMsg, setPolicyMsg] = useState('');

  const [requests, setRequests] = useState([]);
  const [requestsLoaded, setRequestsLoaded] = useState(false);
  const [requestStatusFilter, setRequestStatusFilter] = useState('PENDING');
  const [decisionDrafts, setDecisionDrafts] = useState({});
  const [decidingId, setDecidingId] = useState(null);
  const [requestsMsg, setRequestsMsg] = useState('');

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (tab === 'policies') loadPolicies();
    if (tab === 'requests') loadRequests();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, policyKind, requestStatusFilter]);

  async function load() {
    setLoadError('');
    try {
      const [settingsRes, agenciesRes] = await Promise.all([api.callIntelligenceSettings(), api.callIntelligenceAgencies()]);
      setSettings(settingsRes.settings);
      setDisabledReasonDraft(settingsRes.settings.disabledReason || '');
      setSummary(agenciesRes.summary);
      setAgencies(agenciesRes.agencies);
    } catch (err) {
      setLoadError(err.data?.message || 'Could not load Call Intelligence administration.');
    } finally {
      setLoading(false);
    }
  }

  async function loadAgencies() {
    setBulkMsg('');
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set('search', search.trim());
      if (statusFilter) params.set('status', statusFilter);
      const qs = params.toString();
      const res = await api.callIntelligenceAgencies(qs ? `?${qs}` : '');
      setSummary(res.summary);
      setAgencies(res.agencies);
      setSelectedIds(new Set());
    } catch (err) {
      setBulkMsg(err.data?.message || 'Could not load agencies.');
    }
  }

  async function loadPolicies() {
    setPolicyMsg('');
    try {
      const fn = policyKind === 'company' ? api.callIntelligenceCompanyPolicies : api.callIntelligenceCarrierPolicies;
      const res = await fn();
      setPolicies(res.policies);
      setPoliciesLoaded(true);
    } catch (err) {
      setPolicyMsg(err.data?.message || 'Could not load policies.');
    }
  }

  async function loadRequests() {
    setRequestsMsg('');
    try {
      const qs = requestStatusFilter ? `?status=${requestStatusFilter}` : '';
      const res = await api.callIntelligenceAccessRequests(qs);
      setRequests(res.requests);
      setRequestsLoaded(true);
    } catch (err) {
      setRequestsMsg(err.data?.message || 'Could not load access requests.');
    }
  }

  // ---- Global settings ----

  async function toggleGlobalEnabled(nextEnabled) {
    setSettingsBusy(true);
    setSettingsMsg('');
    try {
      const res = await api.updateCallIntelligenceSettings({ enabled: nextEnabled });
      setSettings(res.settings);
    } catch (err) {
      setSettingsMsg(err.data?.message || 'Could not change the global switch.');
    } finally {
      setSettingsBusy(false);
    }
  }

  async function toggleAccessRequestsOpen(next) {
    setSettingsBusy(true);
    setSettingsMsg('');
    try {
      const res = await api.updateCallIntelligenceSettings({ accessRequestsOpen: next });
      setSettings(res.settings);
    } catch (err) {
      setSettingsMsg(err.data?.message || 'Could not change that setting.');
    } finally {
      setSettingsBusy(false);
    }
  }

  async function saveDisabledReason() {
    setSettingsBusy(true);
    setSettingsMsg('');
    try {
      const res = await api.updateCallIntelligenceSettings({ disabledReason: disabledReasonDraft.trim() || null });
      setSettings(res.settings);
      setSettingsMsg('Saved.');
    } catch (err) {
      setSettingsMsg(err.data?.message || 'Could not save.');
    } finally {
      setSettingsBusy(false);
    }
  }

  // ---- Agency detail ----

  async function openDetail(agencyId) {
    setDetailAgencyId(agencyId);
    setDetail(null);
    setDetailError('');
    setDetailLoading(true);
    setAuthMsg('');
    try {
      const res = await api.callIntelligenceAgencyDetail(agencyId);
      setDetail(res);
      setAuthForm({
        status: res.authorization.status,
        effectiveAt: toDatetimeLocal(res.authorization.effectiveAt),
        expiresAt: toDatetimeLocal(res.authorization.expiresAt),
        approvalReason: res.authorization.approvalReason || '',
        complianceNotes: res.authorization.complianceNotes || '',
        recordingPolicyVersion: res.authorization.recordingPolicyVersion || '',
        privacyPolicyVersion: res.authorization.privacyPolicyVersion || '',
        revocationReason: res.authorization.revocationReason || '',
        reason: '',
        ...Object.fromEntries(CAPABILITIES.map((c) => [c.key, !!res.authorization[c.key]])),
      });
      const drafts = {};
      for (const p of res.producers) drafts[p.userId] = { status: p.status, reason: '' };
      setProducerDrafts(drafts);
    } catch (err) {
      setDetailError(err.data?.message || 'Could not load this agency.');
    } finally {
      setDetailLoading(false);
    }
  }

  function closeDetail() {
    setDetailAgencyId(null);
    setDetail(null);
    setAuthForm(null);
  }

  async function saveAuthorization() {
    setAuthBusy(true);
    setAuthMsg('');
    try {
      const payload = {
        status: authForm.status,
        effectiveAt: fromDatetimeLocal(authForm.effectiveAt),
        expiresAt: fromDatetimeLocal(authForm.expiresAt),
        approvalReason: authForm.approvalReason.trim() || null,
        complianceNotes: authForm.complianceNotes.trim() || null,
        recordingPolicyVersion: authForm.recordingPolicyVersion.trim() || null,
        privacyPolicyVersion: authForm.privacyPolicyVersion.trim() || null,
        revocationReason: authForm.revocationReason.trim() || null,
        reason: authForm.reason.trim() || undefined,
      };
      for (const c of CAPABILITIES) payload[c.key] = !!authForm[c.key];
      await api.updateCallIntelligenceAgency(detailAgencyId, payload);
      setAuthMsg('Saved.');
      await openDetail(detailAgencyId);
      await loadAgencies();
    } catch (err) {
      setAuthMsg(err.data?.message || 'Could not save.');
    } finally {
      setAuthBusy(false);
    }
  }

  async function saveProducer(userId) {
    const draft = producerDrafts[userId];
    if (!draft) return;
    setProducerBusyId(userId);
    try {
      await api.updateCallIntelligenceProducer(detailAgencyId, userId, { status: draft.status, reason: draft.reason.trim() || null });
      await openDetail(detailAgencyId);
    } catch (err) {
      setAuthMsg(err.data?.message || 'Could not update that producer.');
    } finally {
      setProducerBusyId(null);
    }
  }

  async function revokeDevice(deviceId) {
    setDeviceBusyId(deviceId);
    try {
      await api.revokeCallIntelligenceDevice(deviceId);
      await openDetail(detailAgencyId);
    } catch (err) {
      setAuthMsg(err.data?.message || 'Could not revoke that device.');
    } finally {
      setDeviceBusyId(null);
    }
  }

  // ---- Bulk status change ----

  function toggleSelected(agencyId) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(agencyId)) next.delete(agencyId);
      else next.add(agencyId);
      return next;
    });
  }

  async function applyBulk() {
    if (selectedIds.size === 0 || !bulkReason.trim()) return;
    setBulkBusy(true);
    setBulkMsg('');
    try {
      await api.bulkUpdateCallIntelligenceAgencies({ agencyIds: [...selectedIds], status: bulkStatus, reason: bulkReason.trim() });
      setBulkReason('');
      await loadAgencies();
    } catch (err) {
      setBulkMsg(err.data?.message || 'Could not apply that bulk change.');
    } finally {
      setBulkBusy(false);
    }
  }

  // ---- Recording policies ----

  function startEditPolicy(p) {
    setEditingPolicyId(p.id);
    setPolicyForm({
      name: policyKind === 'company' ? p.companyName : p.carrierName,
      agencyId: p.agencyId || '',
      restrictedCapabilities: p.restrictedCapabilities || [],
      policyNotes: p.policyNotes || '',
      documentationUrl: p.documentationUrl || '',
    });
    setPolicyMsg('');
  }

  function cancelEditPolicy() {
    setEditingPolicyId(null);
    setPolicyForm(EMPTY_POLICY_FORM);
  }

  function togglePolicyCapability(cap) {
    setPolicyForm((f) => ({
      ...f,
      restrictedCapabilities: f.restrictedCapabilities.includes(cap)
        ? f.restrictedCapabilities.filter((c) => c !== cap)
        : [...f.restrictedCapabilities, cap],
    }));
  }

  async function submitPolicy(e) {
    e.preventDefault();
    if (!policyForm.name.trim() || policyForm.restrictedCapabilities.length === 0) {
      setPolicyMsg('A name and at least one restricted capability are both required.');
      return;
    }
    setPolicyBusy(true);
    setPolicyMsg('');
    try {
      const payload = {
        name: policyForm.name.trim(),
        agencyId: policyForm.agencyId || null,
        restrictedCapabilities: policyForm.restrictedCapabilities,
        policyNotes: policyForm.policyNotes.trim() || null,
        documentationUrl: policyForm.documentationUrl.trim() || null,
      };
      const createFn = policyKind === 'company' ? api.createCallIntelligenceCompanyPolicy : api.createCallIntelligenceCarrierPolicy;
      const updateFn = policyKind === 'company' ? api.updateCallIntelligenceCompanyPolicy : api.updateCallIntelligenceCarrierPolicy;
      if (editingPolicyId) await updateFn(editingPolicyId, payload);
      else await createFn(payload);
      cancelEditPolicy();
      await loadPolicies();
    } catch (err) {
      setPolicyMsg(err.data?.message || 'Could not save that policy.');
    } finally {
      setPolicyBusy(false);
    }
  }

  async function removePolicy(id) {
    setPolicyBusy(true);
    try {
      const deleteFn = policyKind === 'company' ? api.deleteCallIntelligenceCompanyPolicy : api.deleteCallIntelligenceCarrierPolicy;
      await deleteFn(id);
      await loadPolicies();
    } catch (err) {
      setPolicyMsg(err.data?.message || 'Could not delete that policy.');
    } finally {
      setPolicyBusy(false);
    }
  }

  // ---- Access requests ----

  async function decideRequest(requestId, decision) {
    setDecidingId(requestId);
    try {
      await api.decideCallIntelligenceAccessRequest(requestId, { decision, decisionNote: (decisionDrafts[requestId] || '').trim() || null });
      await loadRequests();
    } catch (err) {
      setRequestsMsg(err.data?.message || 'Could not record that decision.');
    } finally {
      setDecidingId(null);
    }
  }

  if (loading) return <div>Loading…</div>;
  if (loadError) {
    return (
      <div style={s.loadErrorBox}>{loadError}<Button variant="secondary" size="sm" onClick={load}>RETRY</Button></div>
    );
  }

  return (
    <div>
      <SectionHeader>CALL INTELLIGENCE — AGENCY ACCESS MANAGEMENT</SectionHeader>
      <div style={s.helpText}>
        Deny-by-default: an agency captures and analyzes real calls only once it's explicitly APPROVED here with the specific capabilities it needs, on top of whatever company/carrier recording policies restrict it. Nothing grants an agency access on its own — this is the one place access is granted, suspended, or revoked.
      </div>

      <div style={s.tabRow}>
        {TABS.map((t) => (
          <button key={t.key} type="button" style={{ ...s.tabBtn, ...(tab === t.key ? s.tabBtnActive : {}) }} onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'overview' && settings && summary && (
        <div>
          <div style={s.statRow}>
            <StatTile label="TOTAL AGENCIES" value={summary.totalAgencies} />
            <StatTile label="APPROVED" value={summary.authorizedAgencies} tone="green" />
            <StatTile label="PENDING REVIEW" value={summary.pendingAgencies} tone="lime" />
            <StatTile label="SUSPENDED" value={summary.suspendedAgencies} tone="danger" />
          </div>

          <Card style={{ marginTop: 20 }}>
            <div style={s.sectionTitle}>GLOBAL EMERGENCY SHUTOFF</div>
            <div style={s.settingsRow}>
              <div>
                <div style={s.settingsLabel}>Call Intelligence platform-wide</div>
                <div style={s.settingsSub}>
                  {settings.enabled
                    ? 'Currently ON — every APPROVED agency can operate normally.'
                    : "Currently OFF — this denies every agency's capture, regardless of its own authorization."}
                </div>
              </div>
              <Toggle checked={settings.enabled} disabled={settingsBusy} onChange={toggleGlobalEnabled} />
            </div>
            {!settings.enabled && settings.disabledAt && <div style={s.settingsSub}>Disabled {fmt(settings.disabledAt)}.</div>}
            <label style={s.fieldLabel}>
              Shutoff reason (recorded to the audit trail)
              <textarea style={{ ...s.input, minHeight: 60 }} value={disabledReasonDraft} onChange={(e) => setDisabledReasonDraft(e.target.value)} />
            </label>
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <Button variant="secondary" size="sm" disabled={settingsBusy} onClick={saveDisabledReason}>SAVE REASON</Button>
            </div>

            <div style={{ ...s.settingsRow, marginTop: 24 }}>
              <div>
                <div style={s.settingsLabel}>Agency access requests</div>
                <div style={s.settingsSub}>
                  {settings.accessRequestsOpen ? 'Agency owners can currently submit a request for access.' : 'Agency owners cannot submit a new access request right now.'}
                </div>
              </div>
              <Toggle checked={settings.accessRequestsOpen} disabled={settingsBusy} onChange={toggleAccessRequestsOpen} />
            </div>
            {settingsMsg && <div style={s.statusMsg}>{settingsMsg}</div>}
          </Card>
        </div>
      )}

      {tab === 'agencies' && (
        <div>
          <div style={s.filterRow}>
            <input
              style={s.input}
              placeholder="Search by agency name…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && loadAgencies()}
            />
            <select style={s.input} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">All statuses</option>
              {AUTH_STATUSES.map((st) => <option key={st} value={st}>{st}</option>)}
            </select>
            <Button variant="secondary" size="sm" onClick={loadAgencies}>SEARCH</Button>
          </div>

          {selectedIds.size > 0 && (
            <Card style={{ marginBottom: 16, ...s.bulkBar }}>
              <div style={s.settingsLabel}>{selectedIds.size} agenc{selectedIds.size === 1 ? 'y' : 'ies'} selected</div>
              <select style={s.input} value={bulkStatus} onChange={(e) => setBulkStatus(e.target.value)}>
                {AUTH_STATUSES.map((st) => <option key={st} value={st}>{st}</option>)}
              </select>
              <input style={{ ...s.input, flex: 1, minWidth: 160 }} placeholder="Reason (required)" value={bulkReason} onChange={(e) => setBulkReason(e.target.value)} />
              <Button variant="primary" size="sm" disabled={bulkBusy || !bulkReason.trim()} onClick={applyBulk}>APPLY TO {selectedIds.size}</Button>
              <Button variant="ghost" size="sm" onClick={() => setSelectedIds(new Set())}>CLEAR</Button>
            </Card>
          )}
          {bulkMsg && <div style={s.statusMsg}>{bulkMsg}</div>}

          {agencies.length === 0 ? (
            <EmptyState title="No agencies match" description="Try a different search or status filter." />
          ) : (
            <Card style={s.tableCard}>
              {agencies.map((a) => (
                <div key={a.agencyId} style={s.row}>
                  <input type="checkbox" checked={selectedIds.has(a.agencyId)} onChange={() => toggleSelected(a.agencyId)} />
                  <div style={{ flex: 1 }}>
                    <div style={s.rowTitle}>{a.agencyName}</div>
                    <div style={s.rowMeta}>
                      <Badge tone={authStatusTone(a.callIntelligenceStatus)}>{a.callIntelligenceStatus}</Badge>
                      <span style={s.subLine}>{a.producerCount} producer{a.producerCount === 1 ? '' : 's'} · {a.deviceCount} device{a.deviceCount === 1 ? '' : 's'}</span>
                      <span style={s.subLine}>Updated {fmt(a.updatedAt)}</span>
                    </div>
                  </div>
                  <Button variant="secondary" size="sm" onClick={() => openDetail(a.agencyId)}>MANAGE</Button>
                </div>
              ))}
            </Card>
          )}
        </div>
      )}

      {tab === 'policies' && (
        <div>
          <div style={s.tabRow}>
            <button type="button" style={{ ...s.subTabBtn, ...(policyKind === 'company' ? s.subTabBtnActive : {}) }} onClick={() => { setPolicyKind('company'); cancelEditPolicy(); }}>
              COMPANY POLICIES
            </button>
            <button type="button" style={{ ...s.subTabBtn, ...(policyKind === 'carrier' ? s.subTabBtnActive : {}) }} onClick={() => { setPolicyKind('carrier'); cancelEditPolicy(); }}>
              CARRIER POLICIES
            </button>
          </div>

          <Card style={{ marginBottom: 16 }}>
            <form onSubmit={submitPolicy} style={s.form}>
              <div style={s.sectionTitle}>{editingPolicyId ? 'EDIT POLICY' : `NEW ${policyKind.toUpperCase()} POLICY`}</div>
              <label style={s.fieldLabel}>
                {policyKind === 'company' ? 'Company name' : 'Carrier name'}
                <input style={s.input} value={policyForm.name} onChange={(e) => setPolicyForm({ ...policyForm, name: e.target.value })} />
              </label>
              <label style={s.fieldLabel}>
                Scope
                <select style={s.input} value={policyForm.agencyId} onChange={(e) => setPolicyForm({ ...policyForm, agencyId: e.target.value })}>
                  <option value="">Platform-wide (every agency)</option>
                  {agencies.map((a) => <option key={a.agencyId} value={a.agencyId}>{a.agencyName}</option>)}
                </select>
              </label>
              <div style={s.fieldLabel}>
                Restricted capabilities
                <div style={s.roleRow}>
                  {RESTRICTION_CAPABILITIES.map((cap) => (
                    <label key={cap} style={s.roleChip}>
                      <input type="checkbox" checked={policyForm.restrictedCapabilities.includes(cap)} onChange={() => togglePolicyCapability(cap)} />
                      {cap.replaceAll('_', ' ')}
                    </label>
                  ))}
                </div>
              </div>
              <label style={s.fieldLabel}>
                Notes
                <textarea style={{ ...s.input, minHeight: 60 }} value={policyForm.policyNotes} onChange={(e) => setPolicyForm({ ...policyForm, policyNotes: e.target.value })} />
              </label>
              <label style={s.fieldLabel}>
                Documentation URL
                <input style={s.input} value={policyForm.documentationUrl} onChange={(e) => setPolicyForm({ ...policyForm, documentationUrl: e.target.value })} />
              </label>
              {policyMsg && <div style={s.error}>{policyMsg}</div>}
              <div style={{ display: 'flex', gap: 8 }}>
                <Button variant="primary" type="submit" disabled={policyBusy}>{policyBusy ? 'Saving…' : editingPolicyId ? 'SAVE CHANGES' : 'CREATE POLICY'}</Button>
                {editingPolicyId && <Button variant="secondary" type="button" onClick={cancelEditPolicy}>CANCEL</Button>}
              </div>
            </form>
          </Card>

          {!policiesLoaded ? (
            <div>Loading…</div>
          ) : policies.length === 0 ? (
            <EmptyState title="No policies yet" description="Create one above to restrict a company or carrier's calls from certain capabilities." />
          ) : (
            <Card style={s.tableCard}>
              {policies.map((p) => (
                <div key={p.id} style={s.row}>
                  <div style={{ flex: 1 }}>
                    <div style={s.rowTitle}>{policyKind === 'company' ? p.companyName : p.carrierName}</div>
                    <div style={s.rowBody}>{(p.restrictedCapabilities || []).join(', ')}</div>
                    <div style={s.rowMeta}>
                      <Badge tone="neutral">{p.agencyId ? (agencies.find((a) => a.agencyId === p.agencyId)?.agencyName || 'Agency-specific') : 'Platform-wide'}</Badge>
                      <span style={s.subLine}>Verified {fmt(p.lastVerifiedAt)}</span>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <Button variant="ghost" size="sm" onClick={() => startEditPolicy(p)}>EDIT</Button>
                    <Button variant="ghost" size="sm" disabled={policyBusy} onClick={() => removePolicy(p.id)}>DELETE</Button>
                  </div>
                </div>
              ))}
            </Card>
          )}
        </div>
      )}

      {tab === 'requests' && (
        <div>
          <div style={s.helpText}>Approving a request here only moves the agency to PENDING REVIEW for compliance — granting real capabilities is still a separate step in the Agencies tab.</div>
          <div style={s.filterRow}>
            <select style={s.input} value={requestStatusFilter} onChange={(e) => setRequestStatusFilter(e.target.value)}>
              <option value="">All</option>
              <option value="PENDING">Pending</option>
              <option value="APPROVED">Approved</option>
              <option value="REJECTED">Rejected</option>
            </select>
          </div>
          {requestsMsg && <div style={s.statusMsg}>{requestsMsg}</div>}
          {!requestsLoaded ? (
            <div>Loading…</div>
          ) : requests.length === 0 ? (
            <EmptyState title="No access requests" description="An agency owner's submitted request will show up here for review." />
          ) : (
            <Card style={s.tableCard}>
              {requests.map((r) => (
                <div key={r.id} style={s.row}>
                  <div style={{ flex: 1 }}>
                    <div style={s.rowTitle}>{r.authorization?.agency?.name || 'Unknown agency'}</div>
                    <div style={s.rowBody}>{r.reason}</div>
                    {(r.companyAffiliation || r.carrierAffiliation || r.intendedUse) && (
                      <div style={s.rowBody}>
                        {r.companyAffiliation && <>Company: {r.companyAffiliation}. </>}
                        {r.carrierAffiliation && <>Carrier: {r.carrierAffiliation}. </>}
                        {r.intendedUse && <>Intended use: {r.intendedUse}.</>}
                      </div>
                    )}
                    <div style={s.rowMeta}>
                      <Badge tone={r.status === 'PENDING' ? 'warning' : r.status === 'APPROVED' ? 'accent' : 'danger'}>{r.status}</Badge>
                      <span style={s.subLine}>Policies reviewed: {r.policiesReviewed ? 'Yes' : 'No'}</span>
                      <span style={s.subLine}>{fmt(r.createdAt)}</span>
                    </div>
                    {r.status !== 'PENDING' && r.decisionNote && <div style={s.subLine}>Decision note: {r.decisionNote}</div>}
                  </div>
                  {r.status === 'PENDING' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 200 }}>
                      <input
                        style={s.input}
                        placeholder="Decision note (optional)"
                        value={decisionDrafts[r.id] || ''}
                        onChange={(e) => setDecisionDrafts({ ...decisionDrafts, [r.id]: e.target.value })}
                      />
                      <div style={{ display: 'flex', gap: 6 }}>
                        <Button variant="primary" size="sm" disabled={decidingId === r.id} onClick={() => decideRequest(r.id, 'APPROVED')}>APPROVE</Button>
                        <Button variant="danger" size="sm" disabled={decidingId === r.id} onClick={() => decideRequest(r.id, 'REJECTED')}>REJECT</Button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </Card>
          )}
        </div>
      )}

      {detailAgencyId && (
        <Modal title="AGENCY CALL INTELLIGENCE AUTHORIZATION" onClose={closeDetail} maxWidth={760}>
          {detailLoading && <div>Loading…</div>}
          {detailError && <div style={s.error}>{detailError}</div>}
          {detail && authForm && (
            <div>
              <div style={s.modalHeaderRow}>
                <div>
                  <div style={s.rowTitle}>{detail.agency.name}</div>
                  <div style={s.subLine}>Agency status: {detail.agency.status}</div>
                </div>
                <Badge tone={authStatusTone(detail.authorization.status)}>{detail.authorization.status}</Badge>
              </div>

              <div style={s.sectionTitle}>STATUS & CAPABILITIES</div>
              <label style={s.fieldLabel}>
                Status
                <select style={s.input} value={authForm.status} onChange={(e) => setAuthForm({ ...authForm, status: e.target.value })}>
                  {AUTH_STATUSES.map((st) => <option key={st} value={st}>{st}</option>)}
                </select>
              </label>
              <div style={s.capGrid}>
                {CAPABILITIES.map((c) => (
                  <div key={c.key} style={s.capRow}>
                    <Toggle size="sm" checked={!!authForm[c.key]} onChange={(v) => setAuthForm({ ...authForm, [c.key]: v })} />
                    <span style={s.capLabel}>{c.label}</span>
                  </div>
                ))}
              </div>

              <div style={s.twoCol}>
                <label style={s.fieldLabel}>
                  Effective at
                  <input type="datetime-local" style={s.input} value={authForm.effectiveAt} onChange={(e) => setAuthForm({ ...authForm, effectiveAt: e.target.value })} />
                </label>
                <label style={s.fieldLabel}>
                  Expires at
                  <input type="datetime-local" style={s.input} value={authForm.expiresAt} onChange={(e) => setAuthForm({ ...authForm, expiresAt: e.target.value })} />
                </label>
              </div>
              <label style={s.fieldLabel}>
                Approval reason
                <input style={s.input} value={authForm.approvalReason} onChange={(e) => setAuthForm({ ...authForm, approvalReason: e.target.value })} />
              </label>
              <label style={s.fieldLabel}>
                Compliance notes
                <textarea style={{ ...s.input, minHeight: 60 }} value={authForm.complianceNotes} onChange={(e) => setAuthForm({ ...authForm, complianceNotes: e.target.value })} />
              </label>
              <div style={s.twoCol}>
                <label style={s.fieldLabel}>
                  Recording policy version
                  <input style={s.input} value={authForm.recordingPolicyVersion} onChange={(e) => setAuthForm({ ...authForm, recordingPolicyVersion: e.target.value })} />
                </label>
                <label style={s.fieldLabel}>
                  Privacy policy version
                  <input style={s.input} value={authForm.privacyPolicyVersion} onChange={(e) => setAuthForm({ ...authForm, privacyPolicyVersion: e.target.value })} />
                </label>
              </div>
              <label style={s.fieldLabel}>
                Revocation reason
                <input style={s.input} value={authForm.revocationReason} onChange={(e) => setAuthForm({ ...authForm, revocationReason: e.target.value })} />
              </label>
              <label style={s.fieldLabel}>
                History reason (why this change — recorded to the audit trail)
                <input style={s.input} value={authForm.reason} onChange={(e) => setAuthForm({ ...authForm, reason: e.target.value })} />
              </label>
              {authMsg && <div style={s.statusMsg}>{authMsg}</div>}
              <Button variant="primary" size="sm" disabled={authBusy} onClick={saveAuthorization}>{authBusy ? 'Saving…' : 'SAVE AUTHORIZATION'}</Button>

              <div style={{ ...s.sectionTitle, marginTop: 24 }}>HISTORY</div>
              {detail.history.length === 0 ? (
                <div style={s.subLine}>No status changes recorded yet.</div>
              ) : (
                detail.history.map((h) => (
                  <div key={h.id} style={s.historyRow}>
                    <Badge tone="neutral">{h.fromStatus || '—'}</Badge>
                    <span>→</span>
                    <Badge tone={authStatusTone(h.toStatus)}>{h.toStatus}</Badge>
                    <span style={s.subLine}>{fmt(h.createdAt)}</span>
                    {h.reason && <span style={s.subLine}>{h.reason}</span>}
                  </div>
                ))
              )}

              <div style={{ ...s.sectionTitle, marginTop: 24 }}>PRODUCERS</div>
              {detail.producers.length === 0 ? (
                <div style={s.subLine}>No producer eligibility records yet.</div>
              ) : (
                detail.producers.map((p) => {
                  const draft = producerDrafts[p.userId] || { status: p.status, reason: '' };
                  return (
                    <div key={p.id} style={s.historyRow}>
                      <div style={s.rowTitle}>{p.user.firstName} {p.user.lastName}</div>
                      <Badge tone={producerStatusTone(p.status)}>{p.status}</Badge>
                      <select style={s.input} value={draft.status} onChange={(e) => setProducerDrafts({ ...producerDrafts, [p.userId]: { ...draft, status: e.target.value } })}>
                        {PRODUCER_STATUSES.map((st) => <option key={st} value={st}>{st}</option>)}
                      </select>
                      <input
                        style={s.input}
                        placeholder="Reason"
                        value={draft.reason}
                        onChange={(e) => setProducerDrafts({ ...producerDrafts, [p.userId]: { ...draft, reason: e.target.value } })}
                      />
                      <Button variant="ghost" size="sm" disabled={producerBusyId === p.userId} onClick={() => saveProducer(p.userId)}>SAVE</Button>
                    </div>
                  );
                })
              )}

              <div style={{ ...s.sectionTitle, marginTop: 24 }}>DEVICES</div>
              {detail.devices.length === 0 ? (
                <div style={s.subLine}>No paired devices yet.</div>
              ) : (
                detail.devices.map((d) => (
                  <div key={d.id} style={s.historyRow}>
                    <div style={s.rowTitle}>{d.user.firstName} {d.user.lastName}</div>
                    <Badge tone={deviceStatusTone(d.status)}>{d.status}</Badge>
                    <span style={s.subLine}>Paired {fmt(d.pairedAt)} · Last seen {fmt(d.lastSeenAt)}</span>
                    {d.status !== 'REVOKED' && (
                      <Button variant="danger" size="sm" disabled={deviceBusyId === d.id} onClick={() => revokeDevice(d.id)}>REVOKE</Button>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </Modal>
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
  subTabBtn: { padding: '6px 14px', borderRadius: 999, border: '1px solid var(--border-strong)', background: 'transparent', color: 'var(--text-secondary)', fontSize: 11, fontWeight: 700, cursor: 'pointer' },
  subTabBtnActive: { background: 'var(--bg-sunken)', color: 'var(--text-primary)', borderColor: 'var(--accent)' },
  statRow: { display: 'flex', gap: 12, flexWrap: 'wrap' },
  sectionTitle: { fontSize: 12, fontWeight: 700, letterSpacing: 1.5, color: 'var(--text-secondary)', marginBottom: 8 },
  settingsRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 12 },
  settingsLabel: { fontWeight: 700, fontSize: 13, color: 'var(--text-primary)' },
  settingsSub: { fontSize: 11, color: 'var(--text-muted)', marginTop: 2 },
  fieldLabel: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--text-muted)', marginTop: 10 },
  input: { padding: '10px 12px', background: 'var(--bg-sunken)', border: '1px solid var(--border-strong)', borderRadius: 6, color: 'var(--text-primary)' },
  statusMsg: { color: 'var(--text-secondary)', fontSize: 12, marginTop: 8 },
  filterRow: { display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' },
  bulkBar: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  form: { display: 'flex', flexDirection: 'column', gap: 2 },
  roleRow: { display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 4 },
  roleChip: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--text-primary)', cursor: 'pointer' },
  error: { color: 'var(--danger)', fontSize: 12, marginTop: 8 },
  tableCard: { padding: 0, overflow: 'hidden' },
  row: { display: 'flex', alignItems: 'flex-start', gap: 12, padding: '14px 16px', borderBottom: '1px solid var(--border-hairline)' },
  rowTitle: { fontWeight: 700, fontSize: 13, color: 'var(--text-primary)', marginBottom: 4 },
  rowBody: { fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.4, marginBottom: 6 },
  rowMeta: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  subLine: { color: 'var(--text-muted)', fontSize: 10 },
  modalHeaderRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16 },
  capGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 10, margin: '8px 0 4px' },
  capRow: { display: 'flex', alignItems: 'center', gap: 8 },
  capLabel: { fontSize: 12, color: 'var(--text-primary)' },
  twoCol: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 },
  historyRow: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '8px 0', borderBottom: '1px solid var(--border-hairline)', fontSize: 12 },
};
