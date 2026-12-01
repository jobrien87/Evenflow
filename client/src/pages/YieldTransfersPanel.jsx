import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { Card, Badge, Button, SectionHeader, EmptyState, ExportButton, StatTile, BarRow, DateRangeFilter, LeadTypeIcon } from '../ui';
import { resolveDateRange } from '../lib/dateRange';
import { downloadCsv, fetchAllPages } from '../lib/downloadCsv';
import ChatThread from './ChatThread';
import TransferHistoryPanel from './TransferHistoryPanel';
import SaleLogNudge from './SaleLogNudge';

const LEAD_STATUSES = [
  'NEW', 'CONTACTED', 'APPOINTMENT',
  'QUOTED', 'FOLLOW_UP', 'SOLD', 'LOST', 'BAD_CONTACT', 'DUPLICATE', 'DO_NOT_CONTACT', 'ARCHIVED',
];

// SOLD is deliberately excluded from bulk actions — a sale needs a real,
// entered premium/product per lead, which a bulk action can't honestly
// supply (see financialEvents.js's recordLeadSaleRevenue: only real,
// entered numbers, never fabricated).
const BULK_STATUSES = ['CONTACTED', 'FOLLOW_UP', 'LOST', 'BAD_CONTACT', 'DUPLICATE', 'DO_NOT_CONTACT', 'ARCHIVED'];

const TM_PERIODS = [
  { key: 'month', label: 'This month', from: () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); } },
  { key: 'quarter', label: 'This quarter', from: () => { const d = new Date(); return new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3, 1); } },
  { key: 'week', label: 'This week', from: () => { const d = new Date(); const day = d.getDay(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - day); } },
];

function statusTone(status) {
  if (status === 'SOLD') return 'accent';
  if (['LOST', 'BAD_CONTACT', 'DUPLICATE', 'DO_NOT_CONTACT'].includes(status)) return 'danger';
  if (status === 'NEW') return 'warning';
  return 'neutral';
}

// There's no "missed/expired" status in the data model — a transfer that
// sat unclaimed too long is still just a plain NEW lead with no assignee.
// Computed here, client-side, from fields that already exist (status +
// assignedToId + age) rather than inventing new backend state, so a
// genuinely stale, never-claimed transfer reads as distinctly different
// from one that arrived five minutes ago.
const MISSED_AFTER_HOURS = 24;
function isMissed(lead) {
  if (lead.status !== 'NEW' || lead.assignedToId) return false;
  return Date.now() - new Date(lead.receivedAt).getTime() > MISSED_AFTER_HOURS * 60 * 60 * 1000;
}

// A stable, distinct color per Telemarketer id so an Agency Owner can
// pattern-match "who submitted this" across a long list at a glance,
// without reading names on every card. Hashed to a hue rather than
// picked from the app's small semantic token palette (accent/danger/
// warning already carry status meaning) so it scales to any number of
// TMs without colliding with those meanings.
function tmColor(id) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  const hue = hash % 360;
  return `hsl(${hue}, 65%, 55%)`;
}

function tmInitials(user) {
  if (!user) return '?';
  return `${user.firstName?.[0] || ''}${user.lastName?.[0] || ''}`.toUpperCase();
}

// Yield Transfers rebuild: telemarketer submissions are real Leads
// (source: 'telemarketer'), instantly visible here the moment they're
// created — no accept/reject gate, matching the Inferno Connect
// reference. The team-wide chat now lives on its own "Team Chat" tab
// (split out per the user's request); a focused per-lead DISCUSS
// thread is kept here, opened in its own modal.
export default function YieldTransfersPanel() {
  // null = still loading (never fetched yet); [] = fetched, genuinely empty.
  const [leads, setLeads] = useState(null);
  const [leadTotal, setLeadTotal] = useState(0);
  const [error, setError] = useState('');
  const [notEntitled, setNotEntitled] = useState(false);
  const [discussLead, setDiscussLead] = useState(null);
  const [tmFilter, setTmFilter] = useState(null);
  const [selectedIds, setSelectedIds] = useState([]);
  const [bulkStatus, setBulkStatus] = useState(BULK_STATUSES[0]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState('');
  const [view, setView] = useState('live');
  const [tmPeriodKey, setTmPeriodKey] = useState('month');
  const [tmCustomFrom, setTmCustomFrom] = useState('');
  const [tmCustomTo, setTmCustomTo] = useState('');
  const [tmPerformance, setTmPerformance] = useState(null);
  const [tmPerfError, setTmPerfError] = useState('');

  useEffect(() => {
    load();
    const interval = setInterval(load, 8000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    loadTmPerformance();
  }, [tmPeriodKey, tmCustomFrom, tmCustomTo]);

  async function loadTmPerformance() {
    const range = resolveDateRange(tmPeriodKey, TM_PERIODS, tmCustomFrom, tmCustomTo);
    if (!range) return; // custom selected, dates not both picked yet
    setTmPerfError('');
    try {
      const res = await api.telemarketerPerformance(`?from=${range.from}&to=${range.to}`);
      setTmPerformance(res.telemarketers);
    } catch (err) {
      setTmPerfError(err.data?.message || 'Could not load telemarketer performance.');
    }
  }

  // Bounded to recent activity — GET /leads has no date filter by default,
  // so a reseed's entire 6-month transfer history would otherwise mix in
  // with today's genuinely live submissions, burying the handful of
  // recent examples (one completed, one missed) a Platform Owner actually
  // wants to point to here.
  const LIVE_WINDOW_DAYS = 30;

  async function load() {
    try {
      const from = new Date(Date.now() - LIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
      const data = await api.leads(`?source=telemarketer&from=${encodeURIComponent(from)}`);
      setLeads(data.leads);
      setLeadTotal(data.total ?? data.leads.length);
      setNotEntitled(false);
      setError('');
    } catch (err) {
      if (err.data?.error === 'MODULE_NOT_ENTITLED') {
        setNotEntitled(true);
        setLeads([]);
      } else {
        setError(err.data?.message || 'Could not load leads.');
      }
    }
  }

  // GET /leads is server-paginated (25/page) — the leads array in state
  // is only whatever's currently loaded, so an export needs every page,
  // not just what's on screen.
  async function exportAllLeads() {
    const allLeads = await fetchAllPages(
      (page, pageSize) => api.leads(`?source=telemarketer&page=${page}&pageSize=${pageSize}`),
      { itemsKey: 'leads' }
    );
    downloadCsv('yield-transfers-leads', allLeads, [
      { key: (l) => l.customer?.firstName || '', label: 'First Name' },
      { key: (l) => l.customer?.lastName || '', label: 'Last Name' },
      { key: (l) => l.customer?.phoneNormalized || '', label: 'Phone' },
      { key: (l) => l.customer?.email || '', label: 'Email' },
      { key: 'product', label: 'Product' },
      { key: 'status', label: 'Status' },
      { key: (l) => l.createdBy ? `${l.createdBy.firstName} ${l.createdBy.lastName}` : '', label: 'Submitted By' },
      { key: 'receivedAt', label: 'Received At' },
      { key: 'address', label: 'Address' },
      { key: 'city', label: 'City' },
      { key: 'state', label: 'State' },
      { key: 'zip', label: 'Zip' },
      { key: 'vehicleYear', label: 'Vehicle Year' },
      { key: 'vehicleMake', label: 'Vehicle Make' },
      { key: 'vehicleModel', label: 'Vehicle Model' },
      { key: 'currentInsurance', label: 'Current Insurance' },
      { key: 'currentPremium', label: 'Current Premium' },
      { key: 'callbackTime', label: 'Callback Time' },
      { key: 'tmNotes', label: 'TM Notes' },
      { key: 'saleProduct', label: 'Sale Product' },
      { key: (l) => l.salePremiumCents ? (l.salePremiumCents / 100).toFixed(2) : '', label: 'Sale Premium ($)' },
    ]);
  }

  // leads is null only during the very first in-flight fetch — every
  // memo below runs on every render regardless of which loading/error/
  // not-entitled branch is about to be shown, so default to [] rather
  // than guard each call site separately.
  const safeLeads = leads || [];

  const telemarketers = useMemo(() => {
    const byId = new Map();
    for (const lead of safeLeads) {
      if (lead.createdBy && !byId.has(lead.createdBy.id)) byId.set(lead.createdBy.id, lead.createdBy);
    }
    return [...byId.values()];
  }, [safeLeads]);

  const visibleLeads = useMemo(
    () => (tmFilter ? safeLeads.filter((l) => l.createdBy?.id === tmFilter) : safeLeads),
    [safeLeads, tmFilter]
  );

  // At-a-glance summary, computed client-side from the same leads this
  // page already polls every 8s — no extra fetch. Always reflects the
  // full loaded set (not the TM filter), so switching filters below
  // doesn't make these headline numbers jump around.
  const leadStats = useMemo(() => {
    const total = safeLeads.length;
    const byStatus = new Map();
    for (const lead of safeLeads) {
      byStatus.set(lead.status, (byStatus.get(lead.status) || 0) + 1);
    }
    const sold = byStatus.get('SOLD') || 0;
    const closeRate = total > 0 ? Math.round((sold / total) * 100) : null;
    const breakdown = [...byStatus.entries()]
      .map(([status, count]) => ({ status, count }))
      .sort((a, b) => b.count - a.count);
    return { total, sold, closeRate, breakdown };
  }, [safeLeads]);
  const leadsFullyLoaded = safeLeads.length === leadTotal;

  function toggleSelected(leadId) {
    setSelectedIds((prev) => (prev.includes(leadId) ? prev.filter((id) => id !== leadId) : [...prev, leadId]));
  }

  function toggleSelectAllVisible() {
    const visibleIds = visibleLeads.map((l) => l.id);
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id));
    setSelectedIds(allSelected ? [] : visibleIds);
  }

  async function applyBulkStatus() {
    setBulkBusy(true);
    setBulkError('');
    try {
      const results = await Promise.allSettled(
        selectedIds.map((id) => api.dispositionLead(id, { status: bulkStatus }))
      );
      const failed = results.filter((r) => r.status === 'rejected').length;
      if (failed > 0) setBulkError(`${failed} of ${selectedIds.length} lead(s) failed to update.`);
      setSelectedIds([]);
      await load();
    } finally {
      setBulkBusy(false);
    }
  }

  return (
    <div style={s.wrap}>
      <SectionHeader right={view === 'live' && safeLeads.length > 0 && <ExportButton onExport={exportAllLeads} />}>TRANSFERS</SectionHeader>

      <div style={s.viewTabRow}>
        <button type="button" style={s.viewTab(view === 'live')} onClick={() => setView('live')}>LIVE</button>
        <button type="button" style={s.viewTab(view === 'history')} onClick={() => setView('history')}>HISTORY</button>
      </div>

      {view === 'history' ? (
        <TransferHistoryPanel />
      ) : notEntitled ? (
        <EmptyState
          title="Yield Transfers isn't enabled on this plan"
          description="This agency doesn't currently have Yield Transfers enabled. Contact your Platform Owner to turn it on."
        />
      ) : leads === null && error ? (
        <div style={s.loadErrorBlock}>
          <div style={s.error}>{error}</div>
          <Button variant="secondary" size="sm" onClick={load}>RETRY</Button>
        </div>
      ) : leads === null ? (
        <EmptyState title="Loading…" description="Fetching telemarketer-submitted leads." />
      ) : (
        <>
      {error && <div style={s.error}>{error}</div>}

      <section style={s.tmPerfSection}>
        <div style={s.headerRow}>
          <SectionHeader>Telemarketer Performance</SectionHeader>
          <DateRangeFilter
            presets={TM_PERIODS.map((p) => ({ key: p.key, label: p.label.toUpperCase() }))}
            periodKey={tmPeriodKey}
            onSelectPreset={setTmPeriodKey}
            customFrom={tmCustomFrom}
            customTo={tmCustomTo}
            onCustomFromChange={setTmCustomFrom}
            onCustomToChange={setTmCustomTo}
          />
        </div>
        {tmPerfError && <div style={s.error}>{tmPerfError}</div>}
        {!tmPerfError && (!tmPerformance || tmPerformance.length === 0) && (
          <EmptyState title="No telemarketers assigned yet" description="Once a telemarketer is assigned to this agency, their submission and sale numbers show up here." />
        )}
        {tmPerformance && tmPerformance.length > 0 && (
          <Card style={s.tableCard}>
            <div style={s.tmTableHeaderRow}>
              <span style={s.colVendor}>TELEMARKETER</span>
              <span style={s.col}>LEADS SUBMITTED</span>
              <span style={s.col}>SOLD</span>
              <span style={s.col}>SOLD RATE</span>
            </div>
            {tmPerformance.map((tm) => (
              <div key={tm.telemarketerId} style={s.tmTableRow}>
                <span style={s.colVendor}>
                  <span style={s.tmDot(tmColor(tm.telemarketerId))} />
                  {tm.firstName} {tm.lastName}
                </span>
                <span style={s.col}>{tm.leadsSubmitted}</span>
                <span style={s.col}>{tm.soldCount}</span>
                <span style={s.col}>{tm.soldRate === null ? '—' : `${tm.soldRate}%`}</span>
              </div>
            ))}
          </Card>
        )}
      </section>

      {safeLeads.length > 0 && (
        <>
          <div style={s.statsRow}>
            <StatTile
              label="Leads"
              value={leadStats.total}
              sub={leadsFullyLoaded ? undefined : `of ${leadTotal} total`}
            />
            <StatTile label="Sold" value={leadStats.sold} sub={leadStats.sold > 0 ? 'cha-ching' : undefined} />
            <StatTile label="Close Rate" value={leadStats.closeRate === null ? '—' : `${leadStats.closeRate}%`} />
            <StatTile label="Telemarketers" value={telemarketers.length} />
          </div>
          <Card style={s.breakdownCard}>
            <div style={s.breakdownTitle}>BY STATUS</div>
            {leadStats.breakdown.map((row) => (
              <BarRow
                key={row.status}
                label={row.status.replace(/_/g, ' ')}
                value={row.count}
                max={leadStats.total}
                valueLabel={row.count}
              />
            ))}
          </Card>
        </>
      )}

      {telemarketers.length > 1 && (
        <div style={s.tmFilterRow}>
          <button
            type="button"
            style={s.tmChip(tmFilter === null)}
            onClick={() => setTmFilter(null)}
          >
            All
          </button>
          {telemarketers.map((tm) => (
            <button
              key={tm.id}
              type="button"
              style={s.tmChip(tmFilter === tm.id)}
              onClick={() => setTmFilter(tmFilter === tm.id ? null : tm.id)}
            >
              <span style={s.tmDot(tmColor(tm.id))} />
              {tm.firstName} {tm.lastName}
            </button>
          ))}
        </div>
      )}

      {selectedIds.length > 0 && (
        <Card style={s.bulkBar}>
          <span style={s.bulkCount}>{selectedIds.length} selected</span>
          <select style={s.select} value={bulkStatus} onChange={(e) => setBulkStatus(e.target.value)}>
            {BULK_STATUSES.map((st) => <option key={st} value={st}>{st.replace(/_/g, ' ')}</option>)}
          </select>
          <Button variant="primary" size="sm" disabled={bulkBusy} onClick={applyBulkStatus}>
            {bulkBusy ? 'APPLYING…' : `APPLY TO ${selectedIds.length}`}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setSelectedIds([])}>CLEAR</Button>
          {bulkError && <span style={s.bulkError}>{bulkError}</span>}
        </Card>
      )}

      <div style={s.leadsColumn} data-tour="transfers-leads-list">
        {visibleLeads.length === 0 ? (
          <EmptyState
            title="No leads yet"
            description="Telemarketer submissions land here the instant they're sent — nothing to accept or reject, just real leads to work."
          />
        ) : (
          <>
            <button type="button" style={s.selectAllLink} onClick={toggleSelectAllVisible}>
              {visibleLeads.every((l) => selectedIds.includes(l.id)) ? 'Deselect all' : 'Select all visible'}
            </button>
            {visibleLeads.map((lead) => (
              <LeadCard
                key={lead.id}
                lead={lead}
                onDisposition={load}
                onDiscuss={() => setDiscussLead(lead)}
                selected={selectedIds.includes(lead.id)}
                onToggleSelected={() => toggleSelected(lead.id)}
              />
            ))}
          </>
        )}
      </div>

      {discussLead && (
        <ChatThread
          entityType="LEAD"
          entityId={discussLead.id}
          title={`DISCUSS · ${discussLead.customer?.firstName || 'Lead'} ${discussLead.customer?.lastName || ''}`}
          onClose={() => setDiscussLead(null)}
        />
      )}
        </>
      )}
    </div>
  );
}

function InfoRow({ icon, children }) {
  if (!children) return null;
  return <div style={s.infoRow}><span style={s.infoIcon}>{icon}</span>{children}</div>;
}

function LeadCard({ lead, onDisposition, onDiscuss, selected, onToggleSelected }) {
  const c = lead.customer;
  const vehicle = [lead.vehicleYear, lead.vehicleMake, lead.vehicleModel].filter(Boolean).join(' ');
  const home = [lead.ownRent, lead.homeAge && `${lead.homeAge} yrs old`, lead.sqFootage && `${lead.sqFootage} sq ft`].filter(Boolean).join(' · ');
  const carrier = [lead.currentInsurance, lead.currentPremium && `$${lead.currentPremium}/mo`, lead.yearsWithCarrier].filter(Boolean).join(' · ');

  return (
    <Card style={selected ? { ...s.card, ...s.cardSelected } : s.card}>
      <div style={s.cardTop} className="ui-row-stack">
        <div style={s.cardTopLeft}>
          <input type="checkbox" style={s.checkbox} checked={selected} onChange={onToggleSelected} />
          <div>
            <div style={s.name}>
              <LeadTypeIcon type={lead.leadType} style={{ marginRight: 6 }} />
              {c ? `${c.firstName} ${c.lastName}` : 'Lead'}
              {lead.product && <Badge tone="neutral" style={{ marginLeft: 8 }}>{lead.product}</Badge>}
            </div>
            <div style={s.meta}>
              {lead.createdBy && <span style={s.tmBadge(tmColor(lead.createdBy.id))} title={`${lead.createdBy.firstName} ${lead.createdBy.lastName}`}>{tmInitials(lead.createdBy)}</span>}
              Submitted by {lead.createdBy ? `${lead.createdBy.firstName} ${lead.createdBy.lastName}` : 'a telemarketer'} · {new Date(lead.receivedAt).toLocaleString()}
            </div>
            <div style={s.meta}>
              {lead.assignedTo
                ? `Received by ${lead.assignedTo.firstName} ${lead.assignedTo.lastName}`
                : 'Not yet claimed by a producer'}
            </div>
          </div>
        </div>
        <Badge tone={isMissed(lead) ? 'danger' : statusTone(lead.status)}>
          {isMissed(lead) ? 'MISSED — UNCLAIMED' : lead.status.replace(/_/g, ' ')}
        </Badge>
      </div>

      <div style={s.infoGrid}>
        <InfoRow icon="📞">{c?.phoneNormalized || null}</InfoRow>
        <InfoRow icon="✉️">{c?.email || null}</InfoRow>
        <InfoRow icon="🏠">{[lead.address, lead.city, lead.state, lead.zip].filter(Boolean).join(', ') || null}</InfoRow>
        <InfoRow icon="🎂">{lead.dob ? `DOB: ${new Date(lead.dob).toLocaleDateString()}` : null}</InfoRow>
        <InfoRow icon="🚗">{vehicle || null}</InfoRow>
        <InfoRow icon="🏘️">{home || null}</InfoRow>
        <InfoRow icon="🏢">{carrier || null}</InfoRow>
        <InfoRow icon="📅">{lead.callbackTime ? `Callback: ${lead.callbackTime}` : null}</InfoRow>
      </div>

      {lead.tmNotes && (
        <div style={s.notesBox}>
          <strong style={s.notesLabel}>TM Notes:</strong> {lead.tmNotes}
        </div>
      )}

      <div style={s.cardActions}>
        <DispositionControl lead={lead} onDone={onDisposition} />
        <Button variant="secondary" size="sm" onClick={onDiscuss}>DISCUSS</Button>
      </div>
    </Card>
  );
}

function DispositionControl({ lead, onDone }) {
  const [status, setStatus] = useState(lead.status);
  const [premium, setPremium] = useState('');
  const [saleProduct, setSaleProduct] = useState(lead.product || '');
  const [busy, setBusy] = useState(false);
  // Same mandatory gate LeadDetailModal.jsx's disposition flow already
  // enforces — this inline control is a second, separate place a lead can
  // reach SOLD, and must not be allowed to leave one with no Closed Sale
  // behind just because it's a quicker control.
  const [showSaleNudge, setShowSaleNudge] = useState(false);
  const preSoldStatusRef = useRef(lead.status);
  // The nudge's prefill reads lead.salePremiumCents — the premium just
  // typed into this control hasn't round-tripped back onto `lead` yet (the
  // parent list hasn't refetched), so it's merged in here rather than lost.
  const nudgeLeadRef = useRef(lead);

  async function submit() {
    if (status === lead.status) return;
    setBusy(true);
    try {
      await api.dispositionLead(lead.id, {
        status,
        saleProduct: status === 'SOLD' ? saleProduct : undefined,
        salePremiumCents: status === 'SOLD' && premium ? Math.round(parseFloat(premium) * 100) : undefined,
      });
      if (status === 'SOLD') {
        preSoldStatusRef.current = lead.status;
        nudgeLeadRef.current = {
          ...lead,
          salePremiumCents: premium ? Math.round(parseFloat(premium) * 100) : lead.salePremiumCents,
        };
        setShowSaleNudge(true);
      } else {
        onDone();
      }
    } finally {
      setBusy(false);
    }
  }

  async function cancelSaleNudge() {
    setShowSaleNudge(false);
    try {
      await api.dispositionLead(lead.id, { status: preSoldStatusRef.current, note: 'SOLD cancelled — no Closed Sale was logged.' });
    } finally {
      onDone();
    }
  }

  function loggedSaleNudge() {
    setShowSaleNudge(false);
    onDone();
  }

  return (
    <div style={s.dispositionRow}>
      <select style={s.select} value={status} onChange={(e) => setStatus(e.target.value)}>
        {LEAD_STATUSES.map((st) => <option key={st} value={st}>{st.replace(/_/g, ' ')}</option>)}
      </select>
      {status === 'SOLD' && (
        <input style={s.miniInput} placeholder="Premium $" value={premium} onChange={(e) => setPremium(e.target.value)} />
      )}
      <Button variant="primary" size="sm" disabled={busy || status === lead.status} onClick={submit}>SAVE</Button>
      {showSaleNudge && <SaleLogNudge lead={nudgeLeadRef.current} onCancelled={cancelSaleNudge} onLogged={loggedSaleNudge} />}
    </div>
  );
}

const s = {
  wrap: {},
  error: { color: 'var(--danger)', marginBottom: 12, fontSize: 13 },
  loadErrorBlock: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10, padding: '24px 0' },
  viewTabRow: { display: 'flex', gap: 6, marginBottom: 20 },
  viewTab: (active) => ({
    padding: '8px 18px', borderRadius: 6, fontSize: 12, fontWeight: 700, letterSpacing: 0.5, cursor: 'pointer', border: 'none',
    background: active ? 'var(--accent-gradient)' : 'var(--bg-elevated)', color: active ? 'var(--accent-on)' : 'var(--text-secondary)',
  }),
  statsRow: { display: 'flex', gap: 32, marginBottom: 20, flexWrap: 'wrap' },
  breakdownCard: { marginBottom: 16 },
  tmPerfSection: { marginBottom: 28 },
  headerRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10, flexWrap: 'wrap', gap: 8 },
  tableCard: { padding: 0, overflow: 'hidden' },
  tmTableHeaderRow: { display: 'grid', gridTemplateColumns: '2fr 1fr 1fr 1fr', padding: '10px 16px', fontSize: 10, letterSpacing: 1, color: 'var(--text-muted)', fontWeight: 700, borderBottom: '1px solid var(--border-hairline)' },
  tmTableRow: { display: 'grid', gridTemplateColumns: '2fr 1fr 1fr 1fr', padding: '10px 16px', fontSize: 12, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-hairline)', alignItems: 'center' },
  colVendor: { fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 },
  col: { color: 'var(--text-secondary)' },
  breakdownTitle: { color: 'var(--text-muted)', fontSize: 11, letterSpacing: 1.5, fontWeight: 700, marginBottom: 10 },
  tmFilterRow: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 },
  tmChip: (active) => ({
    display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer',
    background: active ? 'var(--accent-gradient-soft)' : 'var(--bg-elevated)', color: active ? 'var(--accent)' : 'var(--text-secondary)',
    border: `1px solid ${active ? 'var(--border-accent)' : 'var(--border-hairline)'}`,
  }),
  tmDot: (color) => ({ width: 8, height: 8, borderRadius: '50%', background: color, flexShrink: 0 }),
  tmBadge: (color) => ({
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 18, height: 18, borderRadius: '50%',
    background: color, color: '#0a0a0a', fontSize: 9, fontWeight: 700, marginRight: 6, verticalAlign: 'middle',
  }),
  bulkBar: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', marginBottom: 12, flexWrap: 'wrap' },
  bulkCount: { fontSize: 12, fontWeight: 700, color: 'var(--text-primary)' },
  bulkError: { color: 'var(--danger)', fontSize: 12 },
  selectAllLink: { background: 'none', border: 'none', color: 'var(--accent)', fontSize: 11, cursor: 'pointer', padding: '2px 0', textAlign: 'left', alignSelf: 'flex-start' },
  leadsColumn: { display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 },
  card: {},
  cardSelected: { outline: '2px solid var(--accent)', outlineOffset: -1 },
  cardTop: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12, gap: 8 },
  cardTopLeft: { display: 'flex', alignItems: 'flex-start', gap: 10 },
  checkbox: { marginTop: 4, width: 16, height: 16, cursor: 'pointer', flexShrink: 0 },
  name: { fontWeight: 700, fontSize: 16, color: 'var(--text-primary)' },
  meta: { color: 'var(--text-muted)', fontSize: 11, marginTop: 2, display: 'flex', alignItems: 'center' },
  infoGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '4px 20px', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 10 },
  infoRow: { display: 'flex', gap: 6, alignItems: 'baseline' },
  infoIcon: { flexShrink: 0 },
  notesBox: {
    background: 'var(--accent-gradient-soft)', border: '1px solid var(--border-accent)', borderRadius: 'var(--radius-sm)',
    padding: 10, fontSize: 12, color: 'var(--text-secondary)', marginBottom: 10, lineHeight: 1.5,
  },
  notesLabel: { color: 'var(--accent)' },
  cardActions: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 8, borderTop: '1px solid var(--border-hairline)' },
  dispositionRow: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
  select: { padding: '6px 8px', background: 'var(--bg-sunken)', border: '1px solid var(--border-strong)', borderRadius: 6, color: 'var(--text-primary)', fontSize: 12 },
  miniInput: { padding: '6px 8px', background: 'var(--bg-sunken)', border: '1px solid var(--border-strong)', borderRadius: 6, color: 'var(--text-primary)', fontSize: 12, width: 90 },
};
