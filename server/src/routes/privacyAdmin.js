// Platform-Owner-only Privacy & Destruction monitoring: the dashboard this
// app's own privacy guarantees are verified against. Summary metrics,
// the destruction-audit trail, calls held in PRIVACY_HOLD pending review,
// and manual force-destroy/retry actions for anything the automatic
// pipeline (jobs/callProcessing.js) and cleanup sweep
// (lib/privacyCleanupJob.js) haven't already resolved on their own.
const express = require('express');
const { prisma } = require('../lib/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { recordAudit } = require('../lib/audit');
const { destroyCallData, destroyTarget, forceDestroyPrivacyHold } = require('../lib/dataDestruction');
const { PRIVACY_HOLD_MAX_HOURS, FAILED_CALL_MAX_RETENTION_HOURS } = require('../lib/privacyCleanupJob');

const router = express.Router();
router.use(requireAuth);
router.use(requireRole('PLATFORM_OWNER'));

function hoursAgo(hours) {
  return new Date(Date.now() - hours * 60 * 60 * 1000);
}

router.get('/summary', async (req, res, next) => {
  try {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [
      pendingDestructions,
      failedDestructions,
      verifiedLast30Days,
      privacyHoldsCount,
      overduePrivacyHolds,
      overdueFailedCalls,
      validatedLast30Days,
    ] = await Promise.all([
      prisma.dataDestructionAudit.count({ where: { status: 'PENDING' } }),
      prisma.dataDestructionAudit.count({ where: { status: 'FAILED' } }),
      prisma.dataDestructionAudit.count({ where: { status: 'VERIFIED', verifiedAt: { gte: thirtyDaysAgo } } }),
      prisma.call.count({ where: { status: 'PRIVACY_HOLD' } }),
      prisma.call.count({ where: { status: 'PRIVACY_HOLD', privacyValidatedAt: { lt: hoursAgo(PRIVACY_HOLD_MAX_HOURS) } } }),
      prisma.call.count({
        where: {
          status: 'FAILED',
          updatedAt: { lt: hoursAgo(FAILED_CALL_MAX_RETENTION_HOURS) },
          OR: [{ storageKey: { not: null } }, { transcript: { not: null } }],
        },
      }),
      prisma.call.findMany({
        where: { privacyValidatedAt: { gte: thirtyDaysAgo } },
        select: { privacyValidationFindings: true },
        take: 10000,
      }),
    ]);

    const dirtyCount = validatedLast30Days.filter((c) => Array.isArray(c.privacyValidationFindings) && c.privacyValidationFindings.length > 0).length;
    const validationFailureRate30d = validatedLast30Days.length > 0 ? dirtyCount / validatedLast30Days.length : null;

    return res.json({
      success: true,
      summary: {
        pendingDestructions,
        failedDestructions,
        verifiedLast30Days,
        privacyHoldsCount,
        overduePrivacyHolds,
        overdueFailedCalls,
        validationFailureRate30d,
        validatedLast30DaysCount: validatedLast30Days.length,
        privacyHoldMaxHours: PRIVACY_HOLD_MAX_HOURS,
        failedCallMaxRetentionHours: FAILED_CALL_MAX_RETENTION_HOURS,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/destruction-audits', async (req, res, next) => {
  try {
    const statusFilter = req.query.status || null;
    const audits = await prisma.dataDestructionAudit.findMany({
      where: statusFilter ? { status: statusFilter } : {},
      include: { call: { select: { id: true, agencyId: true, filename: true, status: true, agency: { select: { name: true } } } } },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    return res.json({ success: true, audits });
  } catch (err) {
    next(err);
  }
});

router.get('/privacy-holds', async (req, res, next) => {
  try {
    const holds = await prisma.call.findMany({
      where: { status: 'PRIVACY_HOLD' },
      select: {
        id: true, agencyId: true, filename: true, privacyValidatedAt: true, privacyValidationFindings: true,
        contextualRedactionApplied: true, createdAt: true, agency: { select: { name: true } },
      },
      orderBy: { privacyValidatedAt: 'asc' },
      take: 200,
    });
    const deadline = hoursAgo(PRIVACY_HOLD_MAX_HOURS);
    return res.json({
      success: true,
      holds: holds.map((h) => ({ ...h, overdue: h.privacyValidatedAt ? h.privacyValidatedAt < deadline : false })),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/calls/:callId/force-destroy', async (req, res, next) => {
  try {
    const call = await prisma.call.findUnique({ where: { id: req.params.callId } });
    if (!call) return res.status(404).json({ success: false, error: 'CALL_NOT_FOUND' });

    const result = call.status === 'PRIVACY_HOLD'
      ? await forceDestroyPrivacyHold(call.id, 'Manually force-destroyed by a Platform Owner.')
      : await destroyCallData(call.id);

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, agencyId: call.agencyId,
      action: 'CALL_INTELLIGENCE_CALL_FORCE_DESTROYED', entityType: 'Call', entityId: call.id,
      after: result, correlationId: req.correlationId,
    });

    return res.json({ success: true, result });
  } catch (err) {
    next(err);
  }
});

router.post('/destruction-audits/:id/retry', async (req, res, next) => {
  try {
    const audit = await prisma.dataDestructionAudit.findUnique({ where: { id: req.params.id } });
    if (!audit) return res.status(404).json({ success: false, error: 'AUDIT_NOT_FOUND' });

    const updated = await destroyTarget(audit.callId, audit.targetType);

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, action: 'CALL_INTELLIGENCE_DESTRUCTION_RETRIED',
      entityType: 'DataDestructionAudit', entityId: audit.id, before: audit, after: updated, correlationId: req.correlationId,
    });

    return res.json({ success: true, audit: updated });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
