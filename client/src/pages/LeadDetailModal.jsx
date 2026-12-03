import { useState, useEffect, useRef } from 'react';
import { api } from '../lib/api';
import { useAuth } from '../lib/AuthContext';
import { Modal, Badge, Button, Icon, LeadTypeIcon, StatTile, MicButton } from '../ui';
import { PRODUCTS, PRODUCT_META } from '../lib/productMeta';
import { LEAD_TYPE_LABELS } from '../lib/leadTypeMeta';
import { fireCelebration } from '../lib/celebrations';
import SaleLogNudge from './SaleLogNudge';

// Matches the server's authorizeLeadAccess write rule exactly: a Producer
// may reassign only a lead actually assigned to them; Owner/Manager/
// Platform Owner may reassign any lead in their agency. Reassignment only
// ever applies to an already-assigned lead — an unassigned one uses claim.
function canReassign(lead, user) {
  if (!lead.assignedToId) return false;
  if (user?.role === 'PRODUCER') return lead.assignedToId === user.id;
  return ['AGENCY_OWNER', 'AGENCY_MANAGER', 'PLATFORM_OWNER'].includes(user?.role);
}

// Matches the server's authorizeLeadAccess write rule exactly (same shape
// as canReassign above, minus the read-only Moshpit-unclaimed allowance,
// which doesn't apply to an edit action): a Producer may only correct a
// lead actually assigned to them; Owner/Manager/Platform Owner may correct
// any lead in their agency.
function canEditLead(lead, user) {
  if (user?.role === 'PRODUCER') return lead.assignedToId === user.id;
  return ['AGENCY_OWNER', 'AGENCY_MANAGER', 'PLATFORM_OWNER'].includes(user?.role);
}

// Hands a lead off to another eligible active LSP in the same agency —
// never touches assignedAt/firstAttemptAt (the server enforces this), so
// reassignment can't be used to restart a lead's SLA clock.
function ReassignControl({ lead, onDone }) {
  const [open, setOpen] = useState(false);
  const [targets, setTargets] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    api.users(`?agencyId=${lead.agencyId}`)
      .then((data) => {
        setTargets((data.users || []).filter((u) => ['PRODUCER', 'AGENCY_MANAGER'].includes(u.role) && u.status === 'ACTIVE' && u.id !== lead.assignedToId));
      })
      .catch(() => {});
  }, [open, lead.agencyId, lead.assignedToId]);

  async function submit() {
    if (!selectedId) return;
    setBusy(true);
    setError('');
    try {
      await api.reassignLead(lead.id, selectedId);
      setOpen(false);
      setSelectedId('');
      await onDone();
    } catch (e) {
      setError(e.data?.message || 'Failed to reassign this lead.');
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>REASSIGN</Button>;
  }

  return (
    <div style={s.reassignRow}>
      <select style={s.select} value={selectedId} onChange={(e) => setSelectedId(e.target.value)} disabled={busy}>
        <option value="">Select teammate…</option>
        {targets.map((t) => (
          <option key={t.id} value={t.id}>{t.firstName} {t.lastName}{t.role === 'AGENCY_MANAGER' ? ' (Manager)' : ''}</option>
        ))}
      </select>
      <Button variant="primary" size="sm" disabled={!selectedId || busy} onClick={submit}>CONFIRM</Button>
      <Button variant="secondary" size="sm" disabled={busy} onClick={() => { setOpen(false); setError(''); setSelectedId(''); }}>CANCEL</Button>
      {error && <div style={s.quickActionsStatus}>{error}</div>}
    </div>
  );
}

const LEAD_STATUSES = [
  'NEW', 'CONTACTED', 'LEFT_VM', 'APPOINTMENT',
  'QUOTED', 'QUOTED_HOT', 'FOLLOW_UP', 'SOLD', 'LOST', 'NOT_INTERESTED', 'BAD_CONTACT',
  'DUPLICATE', 'DO_NOT_CONTACT', 'INELIGIBLE', 'ARCHIVED',
];

const TASK_TYPES = ['FOLLOW_UP', 'CALLBACK', 'APPOINTMENT'];
const ACTIVITY_TYPES = ['CALL', 'EMAIL', 'TEXT'];

const PRODUCT_ABBR = { AUTO: 'AUTO', HOME: 'HOME', RENTERS: 'RENT', LIFE: 'LIFE', HEALTH: 'HLTH', COMMERCIAL: 'COMM', BOAT: 'BOAT', MOTORCYCLE: 'MOTORCYCLE' };

// A cross-sell lead uploaded under AUTO_NO_HOME/HOME_NO_AUTO carries the
// already-held line in crossSellHaveProduct — it stays visible as context
// (the header badge below) but is never an available line to quote.
function getAvailableProducts(lead) {
  return lead.crossSellHaveProduct ? PRODUCTS.filter((p) => p !== lead.crossSellHaveProduct) : PRODUCTS;
}
const PRODUCT_STATUS_OPTIONS = [
  { value: null, label: 'Not Quoted' },
  { value: 'QUOTED', label: 'Quoted' },
  { value: 'SOLD', label: 'Sold' },
];

const ACTIVITY_ICON = { CALL: 'phone', EMAIL: 'mail', TEXT: 'chat' };

// Mirrors server/src/lib/leadStatusAuto.js's STATUS_RANK — used only to
// decide whether the "you touched this lead but never dispositioned it"
// close-reminder should fire (rank < 3 means still a generic auto-state,
// never a real chosen outcome), kept in sync manually like this app's other
// small server/client constant pairs.
const STATUS_RANK = {
  NEW: 0, LEFT_VM: 1, CONTACTED: 2,
  APPOINTMENT: 3, QUOTED: 4, QUOTED_HOT: 4, FOLLOW_UP: 4, SOLD: 5,
  LOST: 99, NOT_INTERESTED: 99, BAD_CONTACT: 99, DUPLICATE: 99, DO_NOT_CONTACT: 99, INELIGIBLE: 99, ARCHIVED: 99,
};

function statusTone(status) {
  if (['SOLD', 'QUOTED_HOT'].includes(status)) return 'accent';
  if (['LOST', 'NOT_INTERESTED', 'BAD_CONTACT', 'DUPLICATE', 'DO_NOT_CONTACT', 'INELIGIBLE'].includes(status)) return 'danger';
  if (status === 'NEW') return 'warning';
  return 'neutral';
}

function InfoRow({ icon, label, children }) {
  if (!children) return null;
  return (
    <div style={s.infoRow}>
      <span style={s.infoIconWrap}><Icon name={icon} size={13} /></span>
      <span style={s.infoLabel}>{label}</span>
      <span style={s.infoValue}>{children}</span>
    </div>
  );
}

// A labeled control — small uppercase caption above an input/select, so a
// form bar reads at a glance instead of a row of unlabeled boxes.
function Field({ label, width, children }) {
  const grow = width === '1fr';
  return (
    <div style={{ ...s.field, ...(grow ? { flex: 1, minWidth: 160 } : { width }) }}>
      <div style={s.fieldLabel}>{label}</div>
      {children}
    </div>
  );
}

// A two-line list row — a small tone-colored icon badge, a bold title line,
// and a muted meta line below — used by Tasks/Activity/History instead of
// cramming a badge + text + meta + button onto one line.
function ListRow({ icon, tone = 'neutral', title, meta, action }) {
  return (
    <div style={s.listRow2}>
      <div style={s.listRowIcon(tone)}><Icon name={icon} size={13} /></div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={s.listRowTitle}>{title}</div>
        <div style={s.listMeta}>{meta}</div>
      </div>
      {action}
    </div>
  );
}

function fmt(dt) {
  return dt ? new Date(dt).toLocaleString() : '';
}

function money(cents) {
  return cents != null ? `$${(cents / 100).toFixed(2)}` : null;
}

export default function LeadDetailModal({ leadId, onClose, onChanged }) {
  const { user } = useAuth();
  const [lead, setLead] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Set true by any real logged action (activity, note, product quote/sale)
  // and cleared the moment a real disposition is saved — drives the
  // close-time reminder below.
  const [touchedSinceDisposition, setTouchedSinceDisposition] = useState(false);
  // A CALL logged with no outcome/note text this session — the one case
  // that always demands a reminder regardless of anything else, since a
  // content-free "logged a call" tells the team nothing about what
  // actually happened.
  const [bareCallLogged, setBareCallLogged] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [showSaleNudge, setShowSaleNudge] = useState(false);
  // The lead's status immediately before a detected transition into SOLD —
  // what cancelling the now-mandatory Closed Sale gate reverts back to.
  const [preSoldStatus, setPreSoldStatus] = useState(null);
  // null until the first real load resolves — guards against firing the
  // nudge just because a lead that was ALREADY sold happens to be opened,
  // rather than a genuine transition into SOLD this session.
  const prevStatusRef = useRef(null);

  useEffect(() => {
    load();
  }, [leadId]);

  async function load() {
    setError('');
    try {
      const data = await api.leadDetail(leadId);
      const prevStatus = prevStatusRef.current;
      if (prevStatus !== null && prevStatus !== 'SOLD' && data.lead.status === 'SOLD') {
        setPreSoldStatus(prevStatus);
        setShowSaleNudge(true);
      }
      prevStatusRef.current = data.lead.status;
      setLead(data.lead);
    } catch (err) {
      setError(err.data?.message || 'Could not load this lead.');
    } finally {
      setLoading(false);
    }
  }

  // Cancelling the mandatory sale gate must not leave a SOLD lead with no
  // Sale behind — that's the exact silent gap this whole change exists to
  // close — so it reverts the status instead of merely hiding the modal.
  async function cancelSaleNudge() {
    setShowSaleNudge(false);
    try {
      await api.dispositionLead(lead.id, { status: preSoldStatus, note: 'SOLD cancelled — no Closed Sale was logged.' });
    } catch (err) {
      setError(err.data?.message || "Could not revert this lead's status — try again.");
    } finally {
      await refresh();
    }
  }

  async function refresh() {
    await load();
    onChanged?.();
  }

  // Called by activity/note/product actions. `meta` (when the caller has
  // it) is `{ type, outcome }` for a logged activity — used only to catch
  // a bare, note-free CALL.
  async function refreshTouched(meta) {
    if (meta?.type === 'CALL' && !meta?.outcome) setBareCallLogged(true);
    setTouchedSinceDisposition(true);
    await refresh();
  }

  async function refreshDispositioned() {
    setTouchedSinceDisposition(false);
    await refresh();
  }

  // Three-part rule: (1) a bare, note-free call always demands a reminder,
  // no matter what else is true — it's zero information. (2) A lead that's
  // ever actually been dispositioned by a human (a real `lead.disposition`
  // event exists in its history, not just an automatic advance) doesn't
  // need re-nagging just because routine follow-up activity got logged on
  // it — that's normal working of an already-real lead, not "untouched."
  // (3) A lead that's NEVER been really dispositioned, still sitting at a
  // generic auto-state (rank < 3) after real work happened on it this
  // session, is exactly the original "still says untouched" complaint.
  function requestClose() {
    if (!lead) return onClose();

    if (bareCallLogged) {
      setConfirmClose(true);
      return;
    }

    const everDispositioned = (lead.events || []).some((e) => e.type === 'lead.disposition');
    if (!everDispositioned && touchedSinceDisposition && (STATUS_RANK[lead.status] ?? 0) < 3) {
      setConfirmClose(true);
      return;
    }

    onClose();
  }

  if (loading) {
    return (
      <Modal onClose={onClose} title="LEAD PROFILE" maxWidth={800}>
        <div style={s.loading}>Loading…</div>
      </Modal>
    );
  }

  if (error || !lead) {
    return (
      <Modal onClose={onClose} title="LEAD PROFILE" maxWidth={800}>
        <div style={s.error}>{error || 'Lead not found.'}</div>
      </Modal>
    );
  }

  const c = lead.customer;

  const productQuotes = lead.productQuotes || [];
  const soldCount = productQuotes.filter((q) => q.status === 'SOLD').length;

  return (
    <Modal onClose={requestClose} title="LEAD PROFILE" maxWidth={800}>
      {confirmClose && (
        <div style={s.confirmOverlay}>
          <div style={s.confirmBox}>
            <div style={s.confirmTitle}>Disposition this lead?</div>
            <div style={s.confirmBody}>
              {bareCallLogged
                ? 'You logged a call with no outcome or note — add what happened, or set a real disposition, before you go.'
                : <>You logged real activity on this lead, but it's still sitting as <strong>{lead.status.replace(/_/g, ' ')}</strong> — pick a real disposition below before you go, or it'll keep showing as untouched.</>}
            </div>
            <div style={s.confirmActions}>
              <Button variant="secondary" size="sm" onClick={() => setConfirmClose(false)}>GO BACK</Button>
              <Button variant="danger" size="sm" onClick={onClose}>CLOSE ANYWAY</Button>
            </div>
          </div>
        </div>
      )}
      {showSaleNudge && (
        <SaleLogNudge
          lead={lead}
          onCancelled={cancelSaleNudge}
          onLogged={() => {
            setShowSaleNudge(false);
            fireCelebration('MONEY', { message: 'Sale logged! 🎉' });
            onChanged?.();
          }}
        />
      )}
      <div style={s.header}>
        <div style={s.headerAvatar}>
          <LeadTypeIcon type={lead.leadType} product={lead.product} crossSellHaveProduct={lead.crossSellHaveProduct} size={22} />
        </div>
        <div style={{ flex: 1 }}>
          <div style={s.name}>{c ? `${c.firstName} ${c.lastName}` : 'Lead'}</div>
          <div style={s.meta}>
            {lead.vendor?.name ? `${lead.vendor.name} · ` : ''}
            {lead.source} · Received {fmt(lead.receivedAt)}
            {lead.assignedTo && ` · Assigned to ${lead.assignedTo.firstName} ${lead.assignedTo.lastName}`}
            {` · ${lead.attemptCount || 0} attempt${lead.attemptCount === 1 ? '' : 's'}`}
          </div>
          {canReassign(lead, user) && (
            <div style={s.reassignWrap}>
              <ReassignControl lead={lead} onDone={refresh} />
            </div>
          )}
        </div>
        <div style={s.headerBadges}>
          {lead.leadType === 'AI_APPOINTMENT' && <Badge tone="accent">After Hours Appts</Badge>}
          {lead.product && <Badge tone="neutral">{lead.product}</Badge>}
          {lead.crossSellHaveProduct && (
            <Badge tone="neutral">Has {PRODUCT_META[lead.crossSellHaveProduct]?.label || lead.crossSellHaveProduct}</Badge>
          )}
          <Badge tone={soldCount > 0 ? 'accent' : 'neutral'}>{soldCount}/{getAvailableProducts(lead).length} SOLD</Badge>
          <Badge tone={statusTone(lead.status)}>{lead.status.replace(/_/g, ' ')}</Badge>
        </div>
      </div>

      <Section title="PRODUCTS" icon="tag">
        <ProductsBlock lead={lead} onDone={refreshTouched} />
      </Section>

      <ContactIntakeBlock lead={lead} user={user} onDone={refreshTouched} />

      {lead.rawImportFields && Object.keys(lead.rawImportFields).length > 0 && (
        // A bulk-import column that didn't match a recognized field (e.g.
        // a phone-number header our synonym list doesn't cover yet) is
        // never dropped — it's captured here under its own original
        // header text, so the data is still visible even when it wasn't
        // promoted into a real field above.
        <Section title="OTHER IMPORTED FIELDS" icon="archive">
          <div style={s.infoGrid}>
            {Object.entries(lead.rawImportFields).map(([header, value]) => (
              <InfoRow key={header} icon="archive" label={header}>{value}</InfoRow>
            ))}
          </div>
        </Section>
      )}

      <Section title="QUICK ACTIONS" icon="sparkle">
        <QuickActionsBlock lead={lead} user={user} onDone={refreshTouched} />
      </Section>

      <Section title="DISPOSITION" icon="flag">
        <DispositionBlock lead={lead} onDone={refreshDispositioned} />
      </Section>

      <Section title={`FOLLOW-UP / APPOINTMENTS (${lead.tasks?.length || 0})`} icon="checklist">
        <TasksBlock lead={lead} user={user} onDone={refresh} />
      </Section>

      <Section title={`ACTIVITY LOG (${lead.activities?.length || 0})`} icon="phone">
        <ActivityBlock lead={lead} onDone={refreshTouched} />
      </Section>

      <Section title={`NOTES (${lead.notes?.length || 0})`} icon="pencil" action={<CopyAllNotesButton lead={lead} />}>
        <NotesBlock lead={lead} onDone={refreshTouched} />
      </Section>

      <Section title={`HISTORY (${lead.events?.length || 0})`} icon="clock">
        <HistoryBlock lead={lead} />
      </Section>
    </Modal>
  );
}

// The shared, single expanded editor — whichever product chip is active
// renders here. Keeping one editor instead of one per product is what keeps
// the section condensed: the chip strip alone shows everything at a glance,
// and only the product actually being worked stretches out.
function ProductEditor({ leadId, product, quote, onDone }) {
  const meta = PRODUCT_META[product];
  const savedStatus = quote?.status || null;
  const savedPremium = quote?.premiumCents != null ? (quote.premiumCents / 100).toFixed(2) : '';
  const [status, setStatus] = useState(savedStatus);
  const [premium, setPremium] = useState(savedPremium);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    setStatus(savedStatus);
    setPremium(savedPremium);
    setErr('');
  }, [product, savedStatus, savedPremium]);

  const dirty = status !== savedStatus || premium !== savedPremium;

  async function save() {
    setBusy(true);
    setErr('');
    try {
      if (status === null) {
        await api.deleteProductQuote(leadId, product);
      } else {
        const premiumCents = premium ? Math.round(parseFloat(premium) * 100) : undefined;
        await api.logProductQuote(leadId, { product, status, premiumCents });
      }
      await onDone();
    } catch (e) {
      setErr(e.data?.message || 'Failed to save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={s.productEditor}>
      <div style={s.productEditorTitle}><Icon name={meta.icon} size={15} style={{ marginRight: 6 }} />{meta.label}</div>
      <div style={s.segmented}>
        {PRODUCT_STATUS_OPTIONS.map((opt) => {
          const active = status === opt.value;
          const disabled = opt.value === null && savedStatus === 'SOLD';
          return (
            <button
              key={opt.label}
              type="button"
              disabled={disabled}
              style={s.segmentButton(active, opt.value, disabled)}
              onClick={() => setStatus(opt.value)}
              title={disabled ? 'A sold product can’t be reverted to Not Quoted here.' : undefined}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
      <div style={s.premiumWrap(status === null)}>
        <span style={s.premiumDollar}>$</span>
        <input
          style={s.premiumInput}
          placeholder="0.00"
          disabled={status === null}
          value={premium}
          onChange={(e) => setPremium(e.target.value)}
        />
        <span style={s.premiumSuffix}>/mo</span>
      </div>
      <Button variant={dirty ? 'primary' : 'secondary'} size="sm" disabled={!dirty || busy} onClick={save}>
        {busy ? '…' : 'SAVE'}
      </Button>
      {err && <div style={s.formError}>{err}</div>}
    </div>
  );
}

// Per-product quote/sale tracker — independent of the lead's overall
// pipeline status. A compact colored chip per product shows the state
// (gray = not quoted, amber = quoted, glowing green = sold) at a glance;
// clicking a chip opens the one shared editor below it to set the status
// and premium. Any chip still gray is what still needs cross-selling.
function ProductsBlock({ lead, onDone }) {
  const quotesByProduct = Object.fromEntries((lead.productQuotes || []).map((q) => [q.product, q]));
  const [expanded, setExpanded] = useState(null);

  const availableProducts = getAvailableProducts(lead);
  const soldRows = (lead.productQuotes || []).filter((q) => q.status === 'SOLD');
  const quotedRows = (lead.productQuotes || []).filter((q) => q.status === 'QUOTED');
  const totalSoldCents = soldRows.reduce((sum, q) => sum + (q.premiumCents || 0), 0);
  const totalQuotedCents = quotedRows.reduce((sum, q) => sum + (q.premiumCents || 0), 0);
  const untouched = availableProducts.filter((p) => !quotesByProduct[p]);

  return (
    <div>
      {lead.crossSellHaveProduct && (
        <div style={s.crossSellHint}>
          <Icon name={PRODUCT_META[lead.crossSellHaveProduct]?.icon} size={13} style={{ marginRight: 6 }} />
          Already has {PRODUCT_META[lead.crossSellHaveProduct]?.label || lead.crossSellHaveProduct} — not quotable here.
        </div>
      )}
      <div style={s.statRow}>
        <StatTile label="SOLD PREMIUM / MO" value={money(totalSoldCents) || '$0.00'} />
        <StatTile label="OPEN QUOTE POTENTIAL / MO" value={money(totalQuotedCents) || '$0.00'} />
        <StatTile label="PRODUCTS SOLD" value={`${soldRows.length}/${availableProducts.length}`} />
      </div>

      <div style={s.chipRow}>
        {availableProducts.map((p) => {
          const q = quotesByProduct[p];
          const tone = q?.status === 'SOLD' ? 'accent' : q?.status === 'QUOTED' ? 'warning' : 'neutral';
          const active = expanded === p;
          return (
            <button key={p} type="button" style={s.chip(tone, active)} onClick={() => setExpanded(active ? null : p)}>
              <Icon name={PRODUCT_META[p].icon} size={13} />
              {PRODUCT_ABBR[p]}
              {q?.premiumCents != null && <span style={s.chipPremium}>{money(q.premiumCents)}</span>}
            </button>
          );
        })}
      </div>

      {expanded && (
        <ProductEditor leadId={lead.id} product={expanded} quote={quotesByProduct[expanded]} onDone={onDone} />
      )}

      {untouched.length > 0 ? (
        <div style={s.crossSellHint}>Needs cross-sell: {untouched.map((p) => PRODUCT_ABBR[p]).join(', ')}</div>
      ) : (
        <div style={s.crossSellHintDone}>Every product has been quoted or sold.</div>
      )}
    </div>
  );
}

// Transfers in particular often come in with a typo'd phone number, a
// transposed digit, or a misheard name — this is the one place that lets
// anyone with write access to the lead fix it, via the same general-
// purpose PATCH /:leadId the server added for exactly this (never
// touching anything that drives SLA timers, assignment, scoring, or sale
// records — see routes/leads.js's updateLeadDetailsSchema). View mode
// reuses the exact same InfoRow grid this section always had; edit mode
// swaps it for a form pre-filled from the lead's current values.
function ContactIntakeBlock({ lead, user, onDone }) {
  const c = lead.customer;
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  function startEdit() {
    setForm({
      firstName: c?.firstName || '',
      lastName: c?.lastName || '',
      phone: c?.phoneNormalized || '',
      email: c?.email || '',
      product: lead.product || '',
      crossSellHaveProduct: lead.crossSellHaveProduct || '',
      leadTypeOverride: lead.leadType || '',
      dob: lead.dob ? new Date(lead.dob).toISOString().slice(0, 10) : '',
      address: lead.address || c?.address || '',
      city: lead.city || c?.city || '',
      state: lead.state || c?.state || '',
      zip: lead.zip || c?.zip || '',
      vehicleYear: lead.vehicleYear || '',
      vehicleMake: lead.vehicleMake || '',
      vehicleModel: lead.vehicleModel || '',
      additionalDrivers: lead.additionalDrivers || '',
      autoClaims: lead.autoClaims || '',
      violations: lead.violations || '',
      ownRent: lead.ownRent || '',
      homeAge: lead.homeAge || '',
      sqFootage: lead.sqFootage || '',
      homeClaims: lead.homeClaims || '',
      currentInsurance: lead.currentInsurance || '',
      currentPremium: lead.currentPremium || '',
      yearsWithCarrier: lead.yearsWithCarrier || '',
      callbackTime: lead.callbackTime || '',
      tmNotes: lead.tmNotes || '',
    });
    setErr('');
    setEditing(true);
  }

  function set(key, value) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  async function save() {
    setBusy(true);
    setErr('');
    try {
      // dob needs to become a real ISO datetime (or stay '' to clear it) —
      // the date input above only ever gives back a plain yyyy-mm-dd.
      const payload = { ...form, dob: form.dob ? new Date(form.dob).toISOString() : '' };
      await api.updateLead(lead.id, payload);
      setEditing(false);
      await onDone();
    } catch (e) {
      setErr(e.data?.message || 'Failed to save changes.');
    } finally {
      setBusy(false);
    }
  }

  const vehicle = [lead.vehicleYear, lead.vehicleMake, lead.vehicleModel].filter(Boolean).join(' ');
  const home = [lead.ownRent, lead.homeAge && `${lead.homeAge} yrs old`, lead.sqFootage && `${lead.sqFootage} sq ft`].filter(Boolean).join(' · ');
  const carrier = [lead.currentInsurance, lead.currentPremium && `$${lead.currentPremium}/mo`, lead.yearsWithCarrier].filter(Boolean).join(' · ');
  const custCarrier = lead.customFields?.currentCarrier;

  const canEdit = canEditLead(lead, user);

  return (
    <Section
      title="CONTACT & INTAKE INFO"
      icon="support"
      action={canEdit && !editing && <Button variant="ghost" size="sm" onClick={startEdit}>EDIT</Button>}
    >
      {!editing ? (
        <>
          <div style={s.infoGrid}>
            <InfoRow icon="phone" label="Phone">{c?.phoneNormalized}</InfoRow>
            <InfoRow icon="mail" label="Email">{c?.email}</InfoRow>
            <InfoRow icon="home" label="Address">{[lead.address || c?.address, lead.city || c?.city, lead.state || c?.state, lead.zip || c?.zip].filter(Boolean).join(', ')}</InfoRow>
            <InfoRow icon="clock" label="DOB">{lead.dob ? new Date(lead.dob).toLocaleDateString() : null}</InfoRow>
            <InfoRow icon="car" label="Vehicle">{vehicle}</InfoRow>
            <InfoRow icon="home" label="Home">{home}</InfoRow>
            <InfoRow icon="briefcase" label="Current carrier">{carrier || custCarrier}</InfoRow>
            <InfoRow icon="clock" label="Callback">{lead.callbackTime}</InfoRow>
            <InfoRow icon="support" label="Additional drivers">{lead.additionalDrivers}</InfoRow>
            <InfoRow icon="flame" label="Violations/Claims">{[lead.autoClaims, lead.violations, lead.homeClaims].filter(Boolean).join(' · ')}</InfoRow>
          </div>
          {lead.tmNotes && (
            <div style={s.notesBox}><strong>Submission notes:</strong> {lead.tmNotes}</div>
          )}
        </>
      ) : (
        <div>
          <div style={s.editGrid}>
            <Field label="First name"><input style={s.input} value={form.firstName} onChange={(e) => set('firstName', e.target.value)} /></Field>
            <Field label="Last name"><input style={s.input} value={form.lastName} onChange={(e) => set('lastName', e.target.value)} /></Field>
            <Field label="Phone"><input style={s.input} value={form.phone} onChange={(e) => set('phone', e.target.value)} /></Field>
            <Field label="Email"><input style={s.input} type="email" value={form.email} onChange={(e) => set('email', e.target.value)} /></Field>
            <Field label="Address"><input style={s.input} value={form.address} onChange={(e) => set('address', e.target.value)} /></Field>
            <Field label="City"><input style={s.input} value={form.city} onChange={(e) => set('city', e.target.value)} /></Field>
            <Field label="State"><input style={s.input} value={form.state} onChange={(e) => set('state', e.target.value)} /></Field>
            <Field label="Zip"><input style={s.input} value={form.zip} onChange={(e) => set('zip', e.target.value)} /></Field>
            <Field label="DOB"><input style={s.input} type="date" value={form.dob} onChange={(e) => set('dob', e.target.value)} /></Field>
            <Field label="Product"><input style={s.input} value={form.product} onChange={(e) => set('product', e.target.value)} /></Field>
            <Field label="Lead source">
              <select style={s.input} value={form.leadTypeOverride} onChange={(e) => set('leadTypeOverride', e.target.value)}>
                <option value="">— unchanged —</option>
                {Object.entries(LEAD_TYPE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            <Field label="Already has (cross-sell)"><input style={s.input} value={form.crossSellHaveProduct} onChange={(e) => set('crossSellHaveProduct', e.target.value)} /></Field>
            <Field label="Vehicle year"><input style={s.input} value={form.vehicleYear} onChange={(e) => set('vehicleYear', e.target.value)} /></Field>
            <Field label="Vehicle make"><input style={s.input} value={form.vehicleMake} onChange={(e) => set('vehicleMake', e.target.value)} /></Field>
            <Field label="Vehicle model"><input style={s.input} value={form.vehicleModel} onChange={(e) => set('vehicleModel', e.target.value)} /></Field>
            <Field label="Additional drivers"><input style={s.input} value={form.additionalDrivers} onChange={(e) => set('additionalDrivers', e.target.value)} /></Field>
            <Field label="Auto claims"><input style={s.input} value={form.autoClaims} onChange={(e) => set('autoClaims', e.target.value)} /></Field>
            <Field label="Violations"><input style={s.input} value={form.violations} onChange={(e) => set('violations', e.target.value)} /></Field>
            <Field label="Own/Rent"><input style={s.input} value={form.ownRent} onChange={(e) => set('ownRent', e.target.value)} /></Field>
            <Field label="Home age"><input style={s.input} value={form.homeAge} onChange={(e) => set('homeAge', e.target.value)} /></Field>
            <Field label="Sq footage"><input style={s.input} value={form.sqFootage} onChange={(e) => set('sqFootage', e.target.value)} /></Field>
            <Field label="Home claims"><input style={s.input} value={form.homeClaims} onChange={(e) => set('homeClaims', e.target.value)} /></Field>
            <Field label="Current insurance"><input style={s.input} value={form.currentInsurance} onChange={(e) => set('currentInsurance', e.target.value)} /></Field>
            <Field label="Current premium"><input style={s.input} value={form.currentPremium} onChange={(e) => set('currentPremium', e.target.value)} /></Field>
            <Field label="Years with carrier"><input style={s.input} value={form.yearsWithCarrier} onChange={(e) => set('yearsWithCarrier', e.target.value)} /></Field>
            <Field label="Callback time"><input style={s.input} value={form.callbackTime} onChange={(e) => set('callbackTime', e.target.value)} /></Field>
          </div>
          <Field label="Submission notes" width="1fr">
            <input style={{ ...s.input, width: '100%' }} value={form.tmNotes} onChange={(e) => set('tmNotes', e.target.value)} />
          </Field>
          {err && <div style={s.formError}>{err}</div>}
          <div style={s.editActions}>
            <Button variant="primary" size="sm" disabled={busy} onClick={save}>{busy ? 'SAVING…' : 'SAVE'}</Button>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setEditing(false)}>CANCEL</Button>
          </div>
        </div>
      )}
    </Section>
  );
}

// Every claim/assign/disposition already writes a real LeadEvent — this
// just surfaces that existing audit trail, so anyone opening the lead can
// see everything that's happened without having to ask around.
function describeEvent(e) {
  const note = e.metadata?.note;
  const product = e.metadata?.product && (PRODUCT_META[e.metadata.product]?.label || e.metadata.product);
  const premium = money(e.metadata?.premiumCents);
  switch (e.type) {
    case 'lead.created':
      return { title: 'Lead created', icon: 'sparkle' };
    case 'lead.created.possible_duplicate':
      return { title: 'Lead created (flagged as a possible duplicate)', icon: 'sparkle', tone: 'danger' };
    case 'lead.assigned':
      return { title: 'Assigned to a producer', icon: 'support' };
    case 'lead.new':
      return { title: 'New lead received', icon: 'sparkle' };
    case 'lead.claimed':
      return { title: 'Claimed from the Moshpit', icon: 'flame' };
    case 'lead.product_quoted':
      return { title: `${product} marked as quoted${premium ? ` (${premium}/mo)` : ''}`, icon: 'tag', tone: 'warning' };
    case 'lead.product_sold':
      return { title: `${product} marked as sold${premium ? ` (${premium}/mo)` : ''}`, icon: 'tag', tone: 'accent' };
    case 'lead.disposition':
      return {
        title: `Disposition: ${e.fromStatus?.replace(/_/g, ' ') || '—'} → ${e.toStatus?.replace(/_/g, ' ') || '—'}${note ? ` — "${note}"` : ''}`,
        icon: 'flag',
      };
    case 'lead.status_auto_advanced':
      return {
        title: `Auto-advanced: ${e.fromStatus?.replace(/_/g, ' ') || '—'} → ${e.toStatus?.replace(/_/g, ' ') || '—'} (real activity logged)`,
        icon: 'refresh',
      };
    default:
      return { title: e.type.replace(/_/g, ' '), icon: 'clock' };
  }
}

function HistoryBlock({ lead }) {
  const events = lead.events || [];
  if (events.length === 0) return <div style={s.empty}>No history yet.</div>;
  return (
    <div style={s.list}>
      {events.map((e) => {
        const d = describeEvent(e);
        return <ListRow key={e.id} icon={d.icon} tone={d.tone} title={d.title} meta={fmt(e.createdAt)} />;
      })}
    </div>
  );
}

function Section({ title, icon, action, children }) {
  return (
    <div style={s.section}>
      <div style={s.sectionTitleRow}>
        <div style={s.sectionTitle}>
          {icon && <Icon name={icon} size={13} style={{ marginRight: 6, color: 'var(--accent)' }} />}
          <span style={s.sectionTitleText}>{title}</span>
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}

// One-click versions of the same real actions ActivityBlock/NotesBlock
// support with a fuller form below — reuses the exact same
// api.logLeadActivity/api.createLeadNote calls, just a faster entry point
// for the common case (matches the old system's "Quick Actions" panel).
function QuickActionsBlock({ lead, user, onDone }) {
  const [busy, setBusy] = useState(null);
  const [status, setStatus] = useState('');
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState('');

  async function quickLog(type, label) {
    setBusy(type);
    setStatus('');
    try {
      await api.logLeadActivity(lead.id, { type, direction: 'OUTBOUND' });
      setStatus(`${label} logged.`);
      await onDone({ type, outcome: undefined });
    } catch (e) {
      setStatus(e.data?.message || `Failed to log ${label.toLowerCase()}.`);
    } finally {
      setBusy(null);
    }
  }

  async function markSent() {
    setBusy('SENT');
    setStatus('');
    try {
      await api.logLeadActivity(lead.id, { type: 'EMAIL', direction: 'OUTBOUND', outcome: 'Quote sent' });
      setStatus('Marked as sent.');
      await onDone();
    } catch (e) {
      setStatus(e.data?.message || 'Failed to mark as sent.');
    } finally {
      setBusy(null);
    }
  }

  async function copyIntro() {
    const c = lead.customer;
    const firstName = c?.firstName || 'there';
    const line = `Hi ${firstName}, this is ${user?.firstName || ''} — following up on your${lead.product ? ` ${lead.product}` : ''} quote request. Do you have a couple minutes to go over some options?`;
    try {
      await navigator.clipboard.writeText(line);
      setStatus('Intro text copied to clipboard.');
    } catch {
      setStatus('Could not copy — clipboard access is blocked.');
    }
  }

  async function addNote() {
    if (!noteText.trim()) return;
    setBusy('NOTE');
    setStatus('');
    try {
      await api.createLeadNote(lead.id, noteText.trim());
      setNoteText('');
      setNoteOpen(false);
      setStatus('Note added.');
      await onDone();
    } catch (e) {
      setStatus(e.data?.message || 'Failed to add note.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <div style={s.quickActionsRow}>
        <Button variant="secondary" size="sm" disabled={busy === 'CALL'} onClick={() => quickLog('CALL', 'Call')}>LOG CALL</Button>
        <Button variant="secondary" size="sm" onClick={copyIntro}>COPY INTRO TEXT</Button>
        <Button variant="secondary" size="sm" disabled={busy === 'SENT'} onClick={markSent}>MARK AS SENT</Button>
        <Button variant="secondary" size="sm" disabled={busy === 'TEXT'} onClick={() => quickLog('TEXT', 'Text')}>LOG TEXT</Button>
        <Button variant="secondary" size="sm" disabled={busy === 'EMAIL'} onClick={() => quickLog('EMAIL', 'Email')}>LOG EMAIL</Button>
        <Button variant="secondary" size="sm" onClick={() => setNoteOpen((v) => !v)}>ADD NOTE</Button>
      </div>
      {noteOpen && (
        <div style={s.formRow}>
          <input style={{ ...s.input, flex: 1 }} placeholder="Quick note…" value={noteText} onChange={(e) => setNoteText(e.target.value)} />
          <Button variant="primary" size="sm" disabled={busy === 'NOTE' || !noteText.trim()} onClick={addNote}>SAVE</Button>
        </div>
      )}
      {status && <div style={s.quickActionsStatus}>{status}</div>}
    </div>
  );
}

function DispositionBlock({ lead, onDone }) {
  const [status, setStatus] = useState(lead.status);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function submit() {
    setBusy(true);
    setErr('');
    try {
      // No celebration here even when this picks SOLD — that now only
      // fires once a real Closed Sale is actually logged (see
      // SaleLogNudge's onLogged below), not the moment the dropdown
      // changes.
      await api.dispositionLead(lead.id, { status, note: note || undefined });
      setNote('');
      await onDone();
    } catch (e) {
      setErr(e.data?.message || 'Failed to update disposition.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div style={s.formBar}>
        <Field label="Status">
          <select style={s.select} value={status} onChange={(e) => setStatus(e.target.value)}>
            {LEAD_STATUSES.map((st) => <option key={st} value={st}>{st.replace(/_/g, ' ')}</option>)}
          </select>
        </Field>
        <Field label="Note (optional)" width="1fr">
          <input style={{ ...s.input, width: '100%' }} placeholder="Add context for this change…" value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Button variant="primary" size="sm" disabled={busy || (status === lead.status && !note)} onClick={submit} style={s.formBarButton}>SAVE</Button>
      </div>
      {err && <div style={s.formError}>{err}</div>}
    </div>
  );
}

function TasksBlock({ lead, user, onDone }) {
  const [type, setType] = useState('FOLLOW_UP');
  const [title, setTitle] = useState('');
  const [dueAt, setDueAt] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function create() {
    if (!title.trim()) return;
    setBusy(true);
    setErr('');
    try {
      await api.createTask({
        leadId: lead.id,
        type,
        title: title.trim(),
        dueAt: dueAt ? new Date(dueAt).toISOString() : undefined,
        assignedToId: user?.id,
      });
      setTitle('');
      setDueAt('');
      await onDone();
    } catch (e) {
      setErr(e.data?.message || 'Failed to create follow-up.');
    } finally {
      setBusy(false);
    }
  }

  async function complete(taskId) {
    await api.completeTask(taskId, { status: 'COMPLETED' });
    await onDone();
  }

  return (
    <div>
      <div style={s.formBar}>
        <Field label="Type">
          <select style={s.select} value={type} onChange={(e) => setType(e.target.value)}>
            {TASK_TYPES.map((t) => <option key={t} value={t}>{t.replace(/_/g, ' ')}</option>)}
          </select>
        </Field>
        <Field label="What needs to happen" width="1fr">
          <input style={{ ...s.input, width: '100%' }} placeholder="e.g. Call back with a home quote" value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Due">
          <input style={s.miniInput} type="datetime-local" value={dueAt} onChange={(e) => setDueAt(e.target.value)} />
        </Field>
        <Button variant="secondary" size="sm" disabled={busy || !title.trim()} onClick={create} style={s.formBarButton}>ADD</Button>
      </div>
      {err && <div style={s.formError}>{err}</div>}

      {(lead.tasks || []).length === 0 ? (
        <div style={s.empty}>No follow-ups scheduled.</div>
      ) : (
        <div style={s.list}>
          {lead.tasks.map((t) => (
            <ListRow
              key={t.id}
              icon="checklist"
              tone={t.status === 'COMPLETED' ? 'accent' : t.status === 'CANCELLED' ? 'danger' : 'warning'}
              title={t.title}
              meta={`${t.type.replace(/_/g, ' ')}${t.dueAt ? ` · due ${fmt(t.dueAt)}` : ''} · ${t.status} · ${t.assignedTo ? `${t.assignedTo.firstName} ${t.assignedTo.lastName}` : 'Unassigned'}`}
              action={t.status === 'OPEN' && <Button variant="ghost" size="sm" onClick={() => complete(t.id)}>MARK DONE</Button>}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ActivityBlock({ lead, onDone }) {
  const [type, setType] = useState('CALL');
  const [direction, setDirection] = useState('OUTBOUND');
  const [outcome, setOutcome] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function log() {
    setBusy(true);
    setErr('');
    try {
      await api.logLeadActivity(lead.id, { type, direction, outcome: outcome || undefined });
      const loggedOutcome = outcome;
      setOutcome('');
      await onDone({ type, outcome: loggedOutcome || undefined });
    } catch (e) {
      setErr(e.data?.message || 'Failed to log activity.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div style={s.formBar}>
        <Field label="Type">
          <select style={s.select} value={type} onChange={(e) => setType(e.target.value)}>
            {ACTIVITY_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </Field>
        <Field label="Direction">
          <select style={s.select} value={direction} onChange={(e) => setDirection(e.target.value)}>
            <option value="OUTBOUND">Outbound</option>
            <option value="INBOUND">Inbound</option>
          </select>
        </Field>
        <Field label="Outcome (optional)" width="1fr">
          <input style={{ ...s.input, width: '100%' }} placeholder="e.g. 'no answer', 'left voicemail'" value={outcome} onChange={(e) => setOutcome(e.target.value)} />
        </Field>
        <MicButton onTranscript={(text) => setOutcome((v) => (v ? `${v} ${text}` : text))} />
        <Button variant="secondary" size="sm" disabled={busy} onClick={log} style={s.formBarButton}>LOG</Button>
      </div>
      {err && <div style={s.formError}>{err}</div>}

      {(lead.activities || []).length === 0 ? (
        <div style={s.empty}>No calls, emails, or texts logged yet.</div>
      ) : (
        <div style={s.list}>
          {lead.activities.map((a) => (
            <ListRow
              key={a.id}
              icon={ACTIVITY_ICON[a.type] || 'phone'}
              title={a.outcome || `${a.direction === 'INBOUND' ? 'Inbound' : 'Outbound'} ${a.type.toLowerCase()}`}
              meta={`${a.createdBy?.firstName || ''} ${a.createdBy?.lastName || ''} · ${fmt(a.occurredAt)}`}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// Pure client-side — concatenates every note (oldest first, matching the
// order they were actually written in) into one plain-text block, for
// pasting straight into eAgent or any other outside system. No backend
// call, nothing stored; reads the exact same lead.notes already loaded.
function CopyAllNotesButton({ lead }) {
  const [copied, setCopied] = useState(false);
  const notes = lead.notes || [];

  async function copyAll() {
    const text = [...notes]
      .reverse()
      .map((n) => `[${fmt(n.createdAt)}] ${n.author?.firstName || ''} ${n.author?.lastName || ''}: ${n.content}`.trim())
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can fail (permissions, insecure context) —
      // nothing else to fall back to here, so just stay silent.
    }
  }

  if (notes.length === 0) return null;
  return (
    <Button variant="ghost" size="sm" onClick={copyAll}>
      {copied ? 'COPIED' : 'COPY ALL NOTES'}
    </Button>
  );
}

function NotesBlock({ lead, onDone }) {
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function add() {
    if (!content.trim()) return;
    setBusy(true);
    setErr('');
    try {
      await api.createLeadNote(lead.id, content.trim());
      setContent('');
      await onDone();
    } catch (e) {
      setErr(e.data?.message || 'Failed to add note.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div style={s.formBar}>
        <Field label="Add a note" width="1fr">
          <input style={{ ...s.input, width: '100%' }} placeholder="Type a note…" value={content} onChange={(e) => setContent(e.target.value)} />
        </Field>
        <MicButton onTranscript={(text) => setContent((v) => (v ? `${v} ${text}` : text))} />
        <Button variant="secondary" size="sm" disabled={busy || !content.trim()} onClick={add} style={s.formBarButton}>ADD NOTE</Button>
      </div>
      {err && <div style={s.formError}>{err}</div>}

      {(lead.notes || []).length === 0 ? (
        <div style={s.empty}>No notes yet.</div>
      ) : (
        <div style={s.list}>
          {lead.notes.map((n) => (
            <ListRow
              key={n.id}
              icon="pencil"
              title={n.content}
              meta={`${n.author?.firstName || ''} ${n.author?.lastName || ''} · ${fmt(n.createdAt)}`}
            />
          ))}
        </div>
      )}
    </div>
  );
}

const s = {
  loading: { color: 'var(--text-secondary)', padding: 20, textAlign: 'center' },
  error: { color: 'var(--danger)', padding: 20, textAlign: 'center' },
  confirmOverlay: {
    position: 'fixed', inset: 0, zIndex: 'var(--z-toast)', background: 'rgba(6, 7, 9, 0.7)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
  },
  confirmBox: {
    width: '100%', maxWidth: 420, padding: 'var(--space-5)', borderRadius: 'var(--radius-md)',
    background: 'var(--bg-elevated)', border: '1px solid var(--border-accent)', boxShadow: 'var(--shadow-glow-accent)',
  },
  confirmTitle: { fontWeight: 700, fontSize: 15, color: 'var(--text-primary)', marginBottom: 8 },
  confirmBody: { fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5 },
  confirmActions: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 },
  header: {
    display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 'var(--space-4)',
    paddingBottom: 'var(--space-4)', borderBottom: '1px solid var(--border-hairline)',
  },
  headerAvatar: {
    width: 44, height: 44, borderRadius: 'var(--radius-md)', flexShrink: 0,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: 'var(--accent-gradient-soft)', border: '1px solid var(--border-accent)', color: 'var(--accent)',
    boxShadow: 'var(--shadow-glow-accent)',
  },
  name: { fontWeight: 700, fontSize: 19, color: 'var(--text-primary)' },
  meta: { color: 'var(--text-muted)', fontSize: 12, marginTop: 4 },
  headerBadges: { display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end', flexShrink: 0 },
  reassignWrap: { marginTop: 8 },
  reassignRow: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
  section: {
    marginBottom: 'var(--space-4)', background: 'var(--bg-sunken)', border: '1px solid var(--border-hairline)',
    borderLeft: '3px solid rgba(198, 255, 46, 0.35)',
    borderRadius: 'var(--radius-md)', padding: 'var(--space-4)',
  },
  sectionTitleRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, gap: 10 },
  sectionTitle: {
    display: 'flex', alignItems: 'center', fontSize: 11,
    letterSpacing: 1.5, fontWeight: 700, textTransform: 'uppercase',
  },
  sectionTitleText: {
    backgroundImage: 'var(--accent-gradient)', WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent',
  },
  infoGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 },
  editGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 10 },
  editActions: { display: 'flex', gap: 8, marginTop: 10 },
  infoRow: { display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 12, color: 'var(--text-secondary)' },
  infoIconWrap: { display: 'inline-flex', color: 'var(--text-muted)', width: 16 },
  infoLabel: { color: 'var(--text-muted)', minWidth: 110 },
  infoValue: { color: 'var(--text-primary)' },
  notesBox: { marginTop: 10, padding: 10, background: 'var(--bg-elevated)', border: '1px solid var(--border-hairline)', borderRadius: 6, fontSize: 12, color: 'var(--text-secondary)' },
  quickActionsRow: { display: 'flex', gap: 8, flexWrap: 'wrap' },
  quickActionsStatus: { color: 'var(--accent)', fontSize: 11, marginTop: 8 },
  formRow: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 },
  formBar: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 10 },
  formBarButton: { flexShrink: 0 },
  field: { display: 'flex', flexDirection: 'column', gap: 4, flex: 'unset' },
  fieldLabel: { fontSize: 10, letterSpacing: 0.5, textTransform: 'uppercase', color: 'var(--text-muted)', fontWeight: 700 },
  select: { padding: '8px 10px', background: 'var(--bg-elevated)', border: '1px solid var(--border-strong)', borderRadius: 6, color: 'var(--text-primary)', fontSize: 12 },
  input: { padding: '8px 10px', background: 'var(--bg-elevated)', border: '1px solid var(--border-strong)', borderRadius: 6, color: 'var(--text-primary)', fontSize: 12, minWidth: 140 },
  miniInput: { padding: '8px 10px', background: 'var(--bg-elevated)', border: '1px solid var(--border-strong)', borderRadius: 6, color: 'var(--text-primary)', fontSize: 12, width: 110 },
  formError: { color: 'var(--danger)', fontSize: 11, width: '100%' },
  empty: { color: 'var(--text-muted)', fontStyle: 'italic', fontSize: 12 },
  list: { display: 'flex', flexDirection: 'column', gap: 6 },
  listRow2: { display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', background: 'var(--bg-elevated)', border: '1px solid var(--border-hairline)', borderRadius: 6 },
  listRowIcon: (tone) => ({
    width: 26, height: 26, borderRadius: '50%', flexShrink: 0,
    display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--bg-sunken)',
    color: tone === 'accent' ? 'var(--accent)' : tone === 'warning' ? 'var(--warning)' : tone === 'danger' ? 'var(--danger)' : 'var(--text-muted)',
  }),
  listRowTitle: { fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' },
  listMeta: { color: 'var(--text-muted)', fontSize: 11, marginTop: 2 },
  statRow: {
    display: 'flex', gap: 24, flexWrap: 'wrap', marginBottom: 14, paddingBottom: 14,
    borderBottom: '1px solid var(--border-hairline)',
  },
  chipRow: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 },
  chip: (tone, active) => ({
    display: 'flex', alignItems: 'center', gap: 6, padding: '8px 12px', borderRadius: 999, cursor: 'pointer',
    border: `1.5px solid ${active ? 'var(--accent)' : tone === 'accent' ? 'var(--border-accent)' : tone === 'warning' ? 'rgba(255, 184, 77, 0.5)' : 'var(--border-strong)'}`,
    background: tone === 'accent' ? 'var(--accent-gradient-soft)' : tone === 'warning' ? 'var(--warning-soft)' : 'var(--bg-elevated)',
    color: tone === 'accent' ? 'var(--accent)' : tone === 'warning' ? 'var(--warning)' : 'var(--text-secondary)',
    boxShadow: tone === 'accent' ? 'var(--shadow-glow-accent)' : 'none',
    fontSize: 12, fontWeight: 700,
    transition: `all var(--dur-fast) var(--ease-standard)`,
  }),
  chipPremium: { fontSize: 10, opacity: 0.85, marginLeft: 2 },
  productEditor: {
    display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: 12, marginBottom: 10,
    borderRadius: 'var(--radius-sm)', background: 'var(--bg-elevated)', border: '1px solid var(--border-hairline)',
  },
  productEditorTitle: { display: 'flex', alignItems: 'center', minWidth: 100, fontWeight: 700, fontSize: 13, color: 'var(--text-primary)' },
  segmented: {
    display: 'flex', border: '1px solid var(--border-strong)', borderRadius: 'var(--radius-sm)', overflow: 'hidden', flexShrink: 0,
  },
  segmentButton: (active, value, disabled) => {
    const activeBg = value === 'SOLD' ? 'var(--accent-gradient)' : value === 'QUOTED' ? 'var(--warning)' : 'var(--bg-elevated)';
    const activeColor = value === 'SOLD' ? 'var(--accent-on)' : value === 'QUOTED' ? '#241a00' : 'var(--text-primary)';
    return {
      padding: '6px 10px', fontSize: 11, fontWeight: 700, border: 'none', cursor: disabled ? 'not-allowed' : 'pointer',
      background: active ? activeBg : 'transparent',
      color: active ? activeColor : 'var(--text-muted)',
      opacity: disabled ? 0.4 : 1,
      borderRight: '1px solid var(--border-strong)',
    };
  },
  premiumWrap: (disabled) => ({
    display: 'flex', alignItems: 'center', gap: 2, padding: '0 8px', borderRadius: 'var(--radius-sm)',
    border: '1px solid var(--border-strong)', background: 'var(--bg-sunken)', opacity: disabled ? 0.4 : 1,
  }),
  premiumDollar: { color: 'var(--text-muted)', fontSize: 12 },
  premiumInput: {
    width: 72, padding: '7px 2px', background: 'transparent', border: 'none', color: 'var(--text-primary)', fontSize: 13, fontWeight: 700,
  },
  premiumSuffix: { color: 'var(--text-muted)', fontSize: 11 },
  crossSellHint: { fontSize: 11, color: 'var(--warning)' },
  crossSellHintDone: { fontSize: 11, color: 'var(--accent)' },
};
