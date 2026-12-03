const { prisma } = require('./db');
const { computeProfitability, computeROI } = require('./financialCalc');
const { computeGoalActual, assembleAgencyReport } = require('./runningReport');
const { computeVendorBreakdown, computeTelemarketerPerformance } = require('./performanceBreakdown');
const { ACTIVE_LEAD_STATUSES } = require('./leadStatusGroups');
const { getRecentForRole } = require('./productUpdates');

// Everything in here is plain arithmetic against real rows — per spec,
// "ED should use deterministic database calculations for goals, pace,
// counts, KPIs, priority" and the LLM should never be asked to compute
// what SQL can compute exactly.

async function buildProducerContext(user) {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

  const [openLeads, untouchedLeads, openTasks, monthlySales, goal, vendorBreakdown] = await Promise.all([
    prisma.lead.count({ where: { assignedToId: user.id, status: { in: ACTIVE_LEAD_STATUSES } } }),
    prisma.lead.count({ where: { assignedToId: user.id, firstAttemptAt: null, archivedAt: null } }),
    prisma.task.count({ where: { assignedToId: user.id, status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
    // Same real "sales this month" count runningReport.js's goal-progress
    // math uses — one source of truth for what "actual" means, whether or
    // not a Goal row happens to exist.
    computeGoalActual({ metric: 'sales', userId: user.id, agencyId: user.agencyId, periodStart: monthStart, periodEnd: monthEnd }),
    prisma.goal.findFirst({ where: { userId: user.id, metric: 'sales', periodStart: { lte: now }, periodEnd: { gte: now } } }),
    // Real per-vendor numbers for this producer's own leads this month —
    // so Ed can answer "which vendor is working for me" grounded in the
    // same numbers the My Leads tab shows, not a second computation.
    user.agencyId ? computeVendorBreakdown({ agencyId: user.agencyId, userId: user.id, from: monthStart, to: monthEnd }) : [],
  ]);

  let pace = null;
  if (goal) {
    const totalDays = Math.max(1, Math.round((monthEnd - monthStart) / 86400000) + 1);
    const elapsedDays = Math.min(totalDays, Math.round((now - monthStart) / 86400000) + 1);
    const expectedByNow = (goal.targetValue * elapsedDays) / totalDays;
    pace = {
      goal: goal.targetValue,
      actual: monthlySales,
      expectedByNow: Math.round(expectedByNow * 10) / 10,
      aheadBehind: Math.round((monthlySales - expectedByNow) * 10) / 10,
    };
  }

  return {
    role: 'PRODUCER',
    firstName: user.firstName,
    openLeads,
    untouchedLeads,
    openTasks,
    monthlySales,
    pace,
    vendorBreakdown,
  };
}

async function buildAgencyOwnerContext(agencyId) {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const [openLeads, overdueLeads, untouchedLeads, inMoshpit, offeredTransfers, acceptedTransfers, rejectedTransfers, revenueAgg, costAgg, producerCount, agencyReport, vendorBreakdown, telemarketerPerformance] = await Promise.all([
    prisma.lead.count({ where: { agencyId, status: { in: ACTIVE_LEAD_STATUSES } } }),
    prisma.lead.count({ where: { agencyId, status: { in: ['NEW'] }, receivedAt: { lt: new Date(now.getTime() - 60 * 60 * 1000) } } }),
    prisma.lead.count({ where: { agencyId, firstAttemptAt: null, archivedAt: null, receivedAt: { gte: monthStart } } }),
    prisma.lead.count({ where: { agencyId, assignedToId: null, archivedAt: null, vendor: { distributionMode: 'MOSHPIT' } } }),
    prisma.transfer.count({ where: { agencyId, createdAt: { gte: monthStart } } }),
    prisma.transfer.count({ where: { agencyId, status: { in: ['ACCEPTED', 'CONNECTED', 'COMPLETED', 'DISPOSITIONED'] }, createdAt: { gte: monthStart } } }),
    prisma.transfer.count({ where: { agencyId, status: 'REJECTED', createdAt: { gte: monthStart } } }),
    prisma.revenueEvent.aggregate({ where: { agencyId, occurredAt: { gte: monthStart } }, _sum: { amountCents: true } }),
    prisma.costEvent.aggregate({ where: { agencyId, occurredAt: { gte: monthStart } }, _sum: { amountCents: true } }),
    prisma.user.count({ where: { agencyId, role: 'PRODUCER', status: 'ACTIVE' } }),
    // Real per-producer Flow Score + trend, reusing the exact same roster
    // assembleAgencyReport already builds for Running Reports — never a
    // second scoring pass — so Ed can answer "who needs attention" grounded
    // in real numbers instead of only aggregate agency totals.
    assembleAgencyReport(agencyId),
    // Real agency-wide vendor performance this month — same numbers the
    // Vendor Leaderboard/Financials pages show, not a second computation.
    computeVendorBreakdown({ agencyId, from: monthStart, to: now }),
    // Real per-TM submission/sold numbers this month — same numbers the
    // Yield Transfers "Telemarketer Performance" section shows.
    computeTelemarketerPerformance({ agencyId, from: monthStart, to: now }),
  ]);

  const revenueCents = revenueAgg._sum.amountCents || 0;
  const costCents = costAgg._sum.amountCents || 0;
  const profitability = computeProfitability({ revenueCents, costCents });

  return {
    role: 'AGENCY_OWNER',
    openLeads,
    overdueLeads,
    untouchedLeads,
    inMoshpit,
    producerCount,
    transfersThisMonth: offeredTransfers,
    transfersAccepted: acceptedTransfers,
    transfersRejected: rejectedTransfers,
    transferAcceptanceRate: offeredTransfers > 0 ? Math.round((acceptedTransfers / offeredTransfers) * 1000) / 10 : null,
    monthRevenue: profitability.revenue,
    monthCost: profitability.cost,
    monthGrossProfit: profitability.grossProfit,
    marginPercent: profitability.marginPercent,
    producerRoster: agencyReport.roster,
    vendorBreakdown,
    telemarketerPerformance,
  };
}

async function buildPlatformOwnerContext() {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const [totalAgencies, activeAgencies, totalTMs, activeTMs, offeredTransfers, missedTransfers, revenueAgg, costAgg, openTickets] = await Promise.all([
    prisma.agency.count(),
    prisma.agency.count({ where: { status: 'ACTIVE' } }),
    prisma.user.count({ where: { role: 'TELEMARKETER' } }),
    prisma.user.count({ where: { role: 'TELEMARKETER', status: 'ACTIVE' } }),
    prisma.transfer.count({ where: { createdAt: { gte: monthStart } } }),
    prisma.transfer.count({ where: { status: 'MISSED', createdAt: { gte: monthStart } } }),
    prisma.revenueEvent.aggregate({ where: { occurredAt: { gte: monthStart } }, _sum: { amountCents: true } }),
    prisma.costEvent.aggregate({ where: { occurredAt: { gte: monthStart } }, _sum: { amountCents: true } }),
    prisma.supportTicket.count({ where: { status: 'OPEN' } }),
  ]);

  const revenueCents = revenueAgg._sum.amountCents || 0;
  const costCents = costAgg._sum.amountCents || 0;
  const profitability = computeProfitability({ revenueCents, costCents });
  const roi = computeROI({ revenueCents, costCents });

  return {
    role: 'PLATFORM_OWNER',
    totalAgencies,
    activeAgencies,
    totalTMs,
    activeTMs,
    transfersThisMonth: offeredTransfers,
    missedTransfers,
    monthRevenue: profitability.revenue,
    monthCost: profitability.cost,
    monthGrossProfit: profitability.grossProfit,
    roiPercent: roi.roiPercent,
    openSupportTickets: openTickets,
  };
}

async function buildContextForUser(user) {
  const base = user.role === 'PRODUCER' ? await buildProducerContext(user)
    : user.role === 'AGENCY_OWNER' || user.role === 'AGENCY_MANAGER' ? await buildAgencyOwnerContext(user.agencyId)
    : user.role === 'PLATFORM_OWNER' ? await buildPlatformOwnerContext()
    : { role: user.role };
  // Real, Platform-Owner-published "what's new" items ED can mention when
  // relevant (see lib/productUpdates.js) — merged in for every role so
  // every context builder above stays untouched.
  const recentProductUpdates = await getRecentForRole(user.role, { limit: 5 });
  return { ...base, recentProductUpdates };
}

// Real deltas since this user's last briefing (or the last 24h, the first
// time) — never a second, editorialized summary, just plain counts/score
// movement the LLM (or the honest deterministic fallback) writes up.
async function buildBriefingContext(user) {
  const since = user.lastBriefingAt || new Date(Date.now() - 24 * 60 * 60 * 1000);
  const now = new Date();
  const sinceHours = Math.max(1, Math.round((now - since) / (60 * 60 * 1000)));
  // Real "what's new since your last briefing" items (lib/productUpdates.js)
  // — the one channel this app has for proactively telling someone about a
  // feature that shipped, rather than only answering when asked.
  const recentProductUpdates = await getRecentForRole(user.role, { sinceDate: since, limit: 5 });

  if (user.role === 'PRODUCER') {
    const [newLeads, newSales, currentSnapshot, priorSnapshot, goal, recentDrillAssignment] = await Promise.all([
      prisma.lead.count({ where: { assignedToId: user.id, receivedAt: { gte: since } } }),
      // Same real Sale/Historical-Data-based count computeGoalActual
      // ('sales') uses everywhere else — a Lead reaching SOLD posts no
      // credit on its own (routes/leads.js's disposition handler), so
      // "new sales" here must never be a disposition-event count either,
      // or Ed's briefing would disagree with monthlySales/pace below and
      // with every other sales number in this app.
      computeGoalActual({ metric: 'sales', userId: user.id, agencyId: user.agencyId, periodStart: since, periodEnd: now }),
      prisma.flowScoreSnapshot.findFirst({ where: { subjectType: 'USER', subjectId: user.id }, orderBy: { computedAt: 'desc' } }),
      prisma.flowScoreSnapshot.findFirst({ where: { subjectType: 'USER', subjectId: user.id, computedAt: { lte: since } }, orderBy: { computedAt: 'desc' } }),
      prisma.goal.findFirst({ where: { userId: user.id, metric: 'sales', periodStart: { lte: now }, periodEnd: { gte: now } } }),
      // The most recent still-open drill assignment — whether a human
      // assigned it or lib/autoDrillAssignment.js did automatically after
      // a call analysis revealed a real weak category. Null the moment
      // it's started/completed, so Ed only nudges about something
      // genuinely still outstanding, never one already acted on.
      prisma.trainingAssignment.findFirst({
        where: { userId: user.id, status: 'ASSIGNED' },
        orderBy: { assignedAt: 'desc' },
        include: { course: { select: { title: true } } },
      }),
    ]);

    let goalPace = null;
    if (goal) {
      const actual = await computeGoalActual({ metric: 'sales', userId: user.id, agencyId: user.agencyId, periodStart: goal.periodStart, periodEnd: goal.periodEnd });
      goalPace = { target: goal.targetValue, actual };
    }

    return {
      role: 'PRODUCER',
      sinceHours,
      newLeads,
      newSales,
      flowScoreNow: currentSnapshot ? currentSnapshot.score : null,
      flowScoreDelta: currentSnapshot && priorSnapshot ? currentSnapshot.score - priorSnapshot.score : null,
      goalPace,
      recentProductUpdates,
      recentDrillAssignment: recentDrillAssignment
        ? { courseTitle: recentDrillAssignment.course.title, assignedAt: recentDrillAssignment.assignedAt }
        : null,
    };
  }

  if (user.role === 'AGENCY_OWNER' || user.role === 'AGENCY_MANAGER') {
    const agencyId = user.agencyId;
    const [newLeads, newTransfers, newSales, currentSnapshot, priorSnapshot] = await Promise.all([
      prisma.lead.count({ where: { agencyId, receivedAt: { gte: since } } }),
      prisma.transfer.count({ where: { agencyId, createdAt: { gte: since } } }),
      // Same real Sale/Historical-Data-based count as the Producer branch
      // above and computeGoalActual('sales') everywhere else — never a
      // Lead-disposition-event count.
      computeGoalActual({ metric: 'sales', agencyId, periodStart: since, periodEnd: now }),
      prisma.flowScoreSnapshot.findFirst({ where: { subjectType: 'AGENCY', subjectId: agencyId }, orderBy: { computedAt: 'desc' } }),
      prisma.flowScoreSnapshot.findFirst({ where: { subjectType: 'AGENCY', subjectId: agencyId, computedAt: { lte: since } }, orderBy: { computedAt: 'desc' } }),
    ]);

    return {
      role: 'AGENCY_OWNER',
      sinceHours,
      newLeads,
      newTransfers,
      newSales,
      flowScoreNow: currentSnapshot ? currentSnapshot.score : null,
      flowScoreDelta: currentSnapshot && priorSnapshot ? currentSnapshot.score - priorSnapshot.score : null,
      recentProductUpdates,
    };
  }

  if (user.role === 'PLATFORM_OWNER') {
    const [newAgencies, newTransfers, missedTransfers] = await Promise.all([
      prisma.agency.count({ where: { createdAt: { gte: since } } }),
      prisma.transfer.count({ where: { createdAt: { gte: since } } }),
      prisma.transfer.count({ where: { status: 'MISSED', createdAt: { gte: since } } }),
    ]);

    return { role: 'PLATFORM_OWNER', sinceHours, newAgencies, newTransfers, missedTransfers, recentProductUpdates };
  }

  return { role: user.role, sinceHours, recentProductUpdates };
}

module.exports = { buildContextForUser, buildProducerContext, buildAgencyOwnerContext, buildPlatformOwnerContext, buildBriefingContext };
