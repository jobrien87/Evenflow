import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useAuth } from '../lib/AuthContext';
import { EdSuggestionBox, DateRangeFilter } from '../ui';
import { resolveDateRange } from '../lib/dateRange';
import { fireCelebration } from '../lib/celebrations';
import { money, centsToDollarInput, dollarsToCents } from '../lib/format';

// Same two presets RunningReportPage.jsx already uses, for the same
// reason: goals, like every other period-scoped report in this app,
// default to "this month" rather than clumping every month ever seeded
// into one flat list.
const PERIODS = [
  { key: 'month', label: 'This month', from: () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); } },
  { key: 'quarter', label: 'This quarter', from: () => { const d = new Date(); return new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3, 1); } },
];

const METRICS = ['sales', 'quotes', 'calls', 'contacts', 'premium_cents', 'items', 'cross_sells', 'winbacks', 'transfers'];
// The one metric whose targetValue/actual are dollar-denominated (stored
// as integer cents) rather than a plain count — everywhere a number for
// this metric is entered or displayed must go through the dollar<->cents
// conversion below, never a raw integer.
const isMoneyMetric = (metric) => metric === 'premium_cents';
function formatMetricValue(metric, value) {
  if (value === null || value === undefined) return null;
  return isMoneyMetric(metric) ? money(value) : value;
}

function formatUserName(user) {
  if (!user) return 'Producer';
  return `${user.firstName} ${user.lastName}`;
}

// Three concepts on one bar: actual progress (the filled portion), the
// goal (the bar's own right edge, since max is always the target), and a
// marker for where the current pace projects landing by period end. The
// marker is clamped to the visible track even when the projection exceeds
// the goal — the exact number is always also in the caption text below.
function PaceBar({ actual, target, pace, metric }) {
  const actualPct = Math.max(0, Math.min(100, target > 0 ? ((actual ?? 0) / target) * 100 : 0));
  const projectedPct = pace && pace.projectedValue != null && target > 0
    ? Math.max(0, Math.min(100, (pace.projectedValue / target) * 100))
    : null;
  return (
    <div style={s.paceTrack}>
      <div style={{ ...s.paceFill, width: `${actualPct}%` }} />
      {projectedPct !== null && (
        <div
          style={{ ...s.paceMarker, left: `${projectedPct}%` }}
          title={`On pace for ${formatMetricValue(metric, pace.projectedValue)} (${pace.projectedPercent}%) by period end`}
        />
      )}
    </div>
  );
}

function paceCaption(pace, metric) {
  if (!pace) return null;
  if (pace.workingDaysElapsed <= 0) {
    return 'Not enough elapsed working days yet to project a pace.';
  }
  const word = pace.onPace === true ? 'On pace to hit goal' : pace.onPace === false ? 'Off pace to hit goal' : 'Not on pace to hit goal at this rate';
  return `${word} — on pace for ${formatMetricValue(metric, pace.projectedValue)} (${pace.projectedPercent}%) by period end · ${pace.workingDaysElapsed} of ${pace.workingDaysTotal} working days elapsed (Mon–Fri, ${pace.timeZone})`;
}

export default function GoalsPanel() {
  const { user } = useAuth();
  const canManage = user?.role !== 'PRODUCER';
  const [goals, setGoals] = useState([]);
  const [agencyTotals, setAgencyTotals] = useState([]);
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ userId: '', metric: 'sales', targetValue: '', periodType: 'monthly', periodStart: '', periodEnd: '' });
  const [status, setStatus] = useState('');
  const [aiText, setAiText] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNote, setAiNote] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState({ metric: 'sales', targetValue: '', periodStart: '', periodEnd: '' });
  const [periodKey, setPeriodKey] = useState('month');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');

  useEffect(() => {
    load();
  }, [periodKey, customFrom, customTo]);

  async function load() {
    setLoadError('');
    const range = resolveDateRange(periodKey, PERIODS, customFrom, customTo);
    if (!range) return; // custom selected, dates not both picked yet
    const params = `?from=${range.from}&to=${range.to}`;
    try {
      const [goalData, userData] = await Promise.all([api.goals(params), canManage ? api.users('') : Promise.resolve({ users: [] })]);
      setGoals(goalData.goals);
      setAgencyTotals(goalData.agencyTotals || []);
      setUsers(userData.users.filter((u) => u.role === 'PRODUCER'));
      if (goalData.goals.some((g) => g.justCompleted)) {
        fireCelebration('CONFETTI', { message: 'Goal complete! 🎯' });
      }
    } catch (err) {
      setLoadError(err.data?.message || 'Could not load goals. Try refreshing.');
    } finally {
      setLoading(false);
    }
  }

  function defaultMonthRange() {
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    const end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);
    return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
  }

  function resetFormFields() {
    const range = defaultMonthRange();
    setForm({ userId: '', metric: 'sales', targetValue: '', periodType: 'monthly', periodStart: range.start, periodEnd: range.end });
  }

  function openForm() {
    resetFormFields();
    setAiNote('');
    setShowForm(true);
  }

  async function parseWithAi() {
    if (!aiText.trim()) return;
    setAiBusy(true);
    setAiNote('');
    try {
      const res = await api.parseGoal(aiText.trim());
      if (!res.available) {
        resetFormFields();
        setShowForm(true);
        setAiNote(res.message || 'AI parsing is not configured — use the form below.');
        return;
      }
      const d = res.draft;
      setForm({
        userId: d.userId || '',
        metric: d.metric,
        targetValue: isMoneyMetric(d.metric) ? centsToDollarInput(d.targetValue) : String(d.targetValue),
        periodType: d.periodType,
        periodStart: d.periodStart.slice(0, 10),
        periodEnd: d.periodEnd.slice(0, 10),
      });
      setAiNote(
        d.unmatchedProducerName
          ? `Couldn't match "${d.unmatchedProducerName}" to an active producer — set manually below, or leave as agency-wide.`
          : 'Review the parsed goal below, then Set Goal.'
      );
      setShowForm(true);
      setAiText('');
    } catch (err) {
      resetFormFields();
      setShowForm(true);
      setAiNote(err.data?.message || 'Could not parse that — use the form below.');
    } finally {
      setAiBusy(false);
    }
  }

  async function submit(e) {
    e.preventDefault();
    setStatus('Saving…');
    try {
      await api.createGoal({
        userId: form.userId || undefined,
        metric: form.metric,
        targetValue: isMoneyMetric(form.metric) ? dollarsToCents(form.targetValue) : parseInt(form.targetValue, 10),
        periodType: form.periodType,
        periodStart: new Date(form.periodStart).toISOString(),
        periodEnd: new Date(form.periodEnd).toISOString(),
      });
      setStatus('Goal set.');
      setShowForm(false);
      setAiNote('');
      await load();
    } catch (err) {
      setStatus(err.data?.message || 'Failed to set goal.');
    }
  }

  async function remove(id) {
    if (!confirm('Delete this goal?')) return;
    await api.deleteGoal(id);
    await load();
  }

  function startEdit(g) {
    setEditingId(g.id);
    setEditForm({
      metric: g.metric,
      targetValue: isMoneyMetric(g.metric) ? centsToDollarInput(g.targetValue) : String(g.targetValue),
      periodStart: new Date(g.periodStart).toISOString().slice(0, 10),
      periodEnd: new Date(g.periodEnd).toISOString().slice(0, 10),
    });
  }

  async function saveEdit() {
    await api.updateGoal(editingId, {
      targetValue: isMoneyMetric(editForm.metric) ? dollarsToCents(editForm.targetValue) : parseInt(editForm.targetValue, 10),
      periodStart: new Date(editForm.periodStart).toISOString(),
      periodEnd: new Date(editForm.periodEnd).toISOString(),
    });
    setEditingId(null);
    await load();
  }

  if (loading) {
    return <div style={s.wrap}>Loading…</div>;
  }

  if (loadError) {
    return (
      <div style={s.wrap}>
        <div style={s.loadErrorBox}>
          {loadError}
          <button style={s.retryButton} onClick={load}>RETRY</button>
        </div>
      </div>
    );
  }

  return (
    <div style={s.wrap}>
      <div style={s.headerRow}>
        <h3 style={s.h3}>{canManage ? `GOALS (${goals.length})` : `MY GOALS (${goals.length})`}</h3>
        <div style={s.headerActions}>
          <DateRangeFilter
            presets={PERIODS.map((p) => ({ key: p.key, label: p.label.toUpperCase() }))}
            periodKey={periodKey}
            onSelectPreset={setPeriodKey}
            customFrom={customFrom}
            customTo={customTo}
            onCustomFromChange={setCustomFrom}
            onCustomToChange={setCustomTo}
          />
          {canManage && <button style={s.smallButton} onClick={openForm}>+ SET GOAL</button>}
        </div>
      </div>

      <div style={{ marginBottom: 16 }}>
        <EdSuggestionBox pageContext="goals" />
      </div>

      {canManage && (
        <div style={s.aiBox} data-tour="goals-ai-box">
          <div style={s.aiLabel}>✨ DESCRIBE A GOAL</div>
          <div style={s.aiRow}>
            <input
              style={s.input}
              placeholder='e.g. "get producers to 10 sales this month"'
              value={aiText}
              onChange={(e) => setAiText(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && parseWithAi()}
            />
            <button style={s.smallButton} disabled={aiBusy || !aiText.trim()} onClick={parseWithAi}>
              {aiBusy ? 'PARSING…' : 'PARSE'}
            </button>
          </div>
          {aiNote && <div style={s.aiNote}>{aiNote}</div>}
        </div>
      )}

      {canManage && showForm && (
        <form onSubmit={submit} style={s.form}>
          <select style={s.input} value={form.userId} onChange={(e) => setForm({ ...form, userId: e.target.value })}>
            <option value="">Whole agency (no specific producer)</option>
            {users.map((u) => <option key={u.id} value={u.id}>{u.firstName} {u.lastName}</option>)}
          </select>
          <select style={s.input} value={form.metric} onChange={(e) => setForm({ ...form, metric: e.target.value })}>
            {METRICS.map((m) => <option key={m} value={m}>{m.replace('_', ' ')}</option>)}
          </select>
          <input
            style={s.input}
            type="number"
            min={isMoneyMetric(form.metric) ? '0.01' : '1'}
            step={isMoneyMetric(form.metric) ? '0.01' : '1'}
            placeholder={isMoneyMetric(form.metric) ? 'Target value ($)' : 'Target value'}
            value={form.targetValue}
            onChange={(e) => setForm({ ...form, targetValue: e.target.value })}
            required
          />
          <select style={s.input} value={form.periodType} onChange={(e) => setForm({ ...form, periodType: e.target.value })}>
            <option value="monthly">Monthly</option>
            <option value="weekly">Weekly</option>
            <option value="quarterly">Quarterly</option>
            <option value="custom">Custom</option>
          </select>
          <div style={s.dateRow}>
            <input style={s.input} type="date" value={form.periodStart} onChange={(e) => setForm({ ...form, periodStart: e.target.value })} required />
            <input style={s.input} type="date" value={form.periodEnd} onChange={(e) => setForm({ ...form, periodEnd: e.target.value })} required />
          </div>
          <button style={s.submitButton} type="submit">Set Goal</button>
          {status && <div style={s.status}>{status}</div>}
        </form>
      )}

      {canManage && agencyTotals.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <h3 style={s.h3}>AGENCY TOTAL</h3>
          {agencyTotals.map((t) => (
            <div key={`${t.metric}|${t.periodType}|${t.periodStart}|${t.periodEnd}`} style={s.goalCard(false)}>
              <div style={s.goalTop} className="ui-row-stack">
                <div>
                  <div style={s.rowTitle}>{t.metric.replace(/_/g, ' ')} — {t.goalCount} producer goal{t.goalCount === 1 ? '' : 's'}</div>
                  <div style={s.rowSub}>{new Date(t.periodStart).toLocaleDateString()} – {new Date(t.periodEnd).toLocaleDateString()}</div>
                </div>
              </div>
              <div style={s.progressWrap}>
                <div style={s.progressLabel}>
                  <span>{formatMetricValue(t.metric, t.totalActual)} / {formatMetricValue(t.metric, t.totalTarget)}</span>
                  <span>{t.totalPercent === null ? '—' : `${t.totalPercent}%`}</span>
                </div>
                <PaceBar actual={t.totalActual} target={t.totalTarget} pace={t.pace} metric={t.metric} />
                {t.pace && <div style={s.paceCaption}>{paceCaption(t.pace, t.metric)}</div>}
              </div>
            </div>
          ))}
        </div>
      )}

      {goals.map((g) => (
        <div key={g.id} style={s.goalCard(g.justCompleted)}>
          {g.justCompleted && <div style={s.celebrationBanner}>🎉 GOAL COMPLETE</div>}
          <div style={s.goalTop} className="ui-row-stack">
            <div>
              <div style={s.rowTitle}>{g.userId ? formatUserName(users.find((u) => u.id === g.userId)) : 'Agency-wide'} — {g.metric.replace(/_/g, ' ')}</div>
              <div style={s.rowSub}>{new Date(g.periodStart).toLocaleDateString()} – {new Date(g.periodEnd).toLocaleDateString()}</div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              {g.completedAt && !g.justCompleted && <span style={s.completedBadge}>COMPLETED</span>}
              {canManage && <button style={s.editButton} onClick={() => startEdit(g)}>EDIT</button>}
              {canManage && <button style={s.deleteButton} onClick={() => remove(g.id)}>DELETE</button>}
            </div>
          </div>

          {canManage && editingId === g.id ? (
            <div style={s.editRow}>
              <input
                style={s.input}
                type="number"
                min={isMoneyMetric(editForm.metric) ? '0.01' : '1'}
                step={isMoneyMetric(editForm.metric) ? '0.01' : '1'}
                value={editForm.targetValue}
                onChange={(e) => setEditForm({ ...editForm, targetValue: e.target.value })}
              />
              <input style={s.input} type="date" value={editForm.periodStart} onChange={(e) => setEditForm({ ...editForm, periodStart: e.target.value })} />
              <input style={s.input} type="date" value={editForm.periodEnd} onChange={(e) => setEditForm({ ...editForm, periodEnd: e.target.value })} />
              <button style={s.smallButton} onClick={saveEdit}>SAVE</button>
              <button style={s.editButton} onClick={() => setEditingId(null)}>CANCEL</button>
            </div>
          ) : (
            <div style={s.progressWrap} data-tour="goals-pace-bar">
              <div style={s.progressLabel}>
                <span>{g.actual === null ? 'No data yet' : `${formatMetricValue(g.metric, g.actual)} / ${formatMetricValue(g.metric, g.targetValue)}`}</span>
                <span>{g.progressPercent === null ? '—' : `${g.progressPercent}%`}</span>
              </div>
              <PaceBar actual={g.actual} target={g.targetValue} pace={g.pace} metric={g.metric} />
              {g.pace && <div style={s.paceCaption}>{paceCaption(g.pace, g.metric)}</div>}
            </div>
          )}
        </div>
      ))}
      {goals.length === 0 && <div style={s.empty}>No goals set yet — producer pace tracking has nothing to compare against until one is.</div>}
    </div>
  );
}

const s = {
  wrap: {},
  loadErrorBox: { background: 'var(--danger-soft)', border: '1px solid rgba(255, 77, 94, 0.4)', color: 'var(--danger)', padding: 16, borderRadius: 8, fontSize: 13, display: 'flex', alignItems: 'center', gap: 12 },
  retryButton: { padding: '6px 14px', background: 'transparent', border: '1px solid var(--danger)', color: 'var(--danger)', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 700 },
  headerRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12, flexWrap: 'wrap', gap: 10 },
  headerActions: { display: 'flex', alignItems: 'flex-start', gap: 10 },
  h3: { color: 'var(--text-secondary)', fontSize: 12, letterSpacing: 2 },
  smallButton: { padding: '8px 14px', background: 'var(--accent-gradient)', color: 'var(--accent-on)', border: 'none', borderRadius: 6, fontWeight: 700, cursor: 'pointer', fontSize: 12 },
  aiBox: { background: 'var(--accent-gradient-soft)', border: '1px solid var(--border-accent)', borderRadius: 8, padding: 14, marginBottom: 14 },
  aiLabel: { fontSize: 10, color: 'var(--accent)', fontWeight: 700, letterSpacing: 1, marginBottom: 8 },
  aiRow: { display: 'flex', gap: 8 },
  aiNote: { color: 'var(--text-secondary)', fontSize: 12, marginTop: 8, lineHeight: 1.4 },
  form: { display: 'flex', flexDirection: 'column', gap: 10, background: 'var(--bg-elevated)', padding: 16, borderRadius: 8, marginBottom: 12, border: '1px solid var(--border-hairline)' },
  input: { padding: '10px 12px', background: 'var(--bg-sunken)', border: '1px solid var(--border-strong)', borderRadius: 6, color: 'var(--text-primary)', width: '100%', boxSizing: 'border-box' },
  dateRow: { display: 'flex', gap: 8 },
  submitButton: { padding: '10px', background: 'var(--accent-gradient)', color: 'var(--accent-on)', border: 'none', borderRadius: 6, fontWeight: 700, cursor: 'pointer' },
  status: { color: 'var(--accent)', fontSize: 12 },
  goalCard: (justCompleted) => ({
    background: 'var(--bg-elevated)',
    border: justCompleted ? '1px solid var(--border-accent)' : '1px solid var(--border-hairline)',
    borderRadius: 8, padding: 14, marginBottom: 10,
    boxShadow: justCompleted ? 'var(--shadow-glow-accent)' : undefined,
  }),
  celebrationBanner: {
    fontSize: 11, fontWeight: 700, letterSpacing: 1, color: 'var(--accent-on)',
    background: 'var(--accent-gradient)', display: 'inline-block', padding: '3px 10px', borderRadius: 4, marginBottom: 10,
  },
  goalTop: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  rowTitle: { fontWeight: 600, fontSize: 14, color: 'var(--text-primary)', textTransform: 'capitalize' },
  rowSub: { color: 'var(--text-muted)', fontSize: 12 },
  completedBadge: { fontSize: 10, color: 'var(--accent)', border: '1px solid var(--border-accent)', padding: '4px 8px', borderRadius: 4, alignSelf: 'center' },
  editButton: { fontSize: 10, color: 'var(--text-secondary)', border: '1px solid var(--border-strong)', background: 'none', padding: '4px 8px', borderRadius: 4, cursor: 'pointer' },
  deleteButton: { fontSize: 10, color: 'var(--danger)', border: '1px solid rgba(255, 77, 94, 0.4)', background: 'none', padding: '4px 8px', borderRadius: 4, cursor: 'pointer' },
  editRow: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
  progressWrap: {},
  progressLabel: { display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 },
  paceTrack: { position: 'relative', background: 'var(--bg-sunken)', border: '1px solid var(--border-hairline)', borderRadius: 999, height: 8, overflow: 'visible' },
  paceFill: { position: 'absolute', top: 0, left: 0, height: '100%', borderRadius: 999, background: 'var(--accent-gradient)', transition: 'width var(--dur-base) var(--ease-standard)' },
  paceMarker: { position: 'absolute', top: -3, bottom: -3, width: 2, background: '#e8b923', transform: 'translateX(-1px)' },
  paceCaption: { color: 'var(--text-muted)', fontSize: 11, marginTop: 6, lineHeight: 1.4 },
  empty: { color: 'var(--text-muted)', fontStyle: 'italic', fontSize: 13 },
};
