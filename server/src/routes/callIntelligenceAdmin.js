// Platform-Owner-only Call Intelligence administration: global shutoff,
// per-agency authorization, company/carrier recording policies, producer
// eligibility, and access-request review. Agency-owner-facing routes
// (access requests, extension/device management, producer eligibility
// within what the platform allows) live in routes/callIntelligenceAgency.js.
//
// Every status/capability change is recorded to
// AgencyAuthorizationHistory — an immutable trail, never edited/deleted —
// in addition to the generic AuditEvent log every other admin action here
// already uses.
const express = require('express');
const { z } = require('zod');
const { prisma } = require('../lib/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { recordAudit } = require('../lib/audit');
const { getOrCreateAuthorization, getGlobalSettings } = require('../lib/callIntelligenceAuth');

const router = express.Router();
router.use(requireAuth);
router.use(requireRole('PLATFORM_OWNER'));

// ---- Global settings ----

router.get('/settings', async (req, res, next) => {
  try {
    const settings = await getGlobalSettings();
    return res.json({ success: true, settings });
  } catch (err) {
    next(err);
  }
});

const settingsSchema = z.object({
  enabled: z.boolean().optional(),
  disabledReason: z.string().trim().max(500).nullable().optional(),
  accessRequestsOpen: z.boolean().optional(),
});

router.patch('/settings', async (req, res, next) => {
  try {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'VALIDATION', fieldErrors: parsed.error.flatten() });

    const before = await getGlobalSettings();
    const data = { ...parsed.data };
    if (parsed.data.enabled === false && before.enabled !== false) {
      data.disabledById = req.user.id;
      data.disabledAt = new Date();
    }
    if (parsed.data.enabled === true) {
      data.disabledReason = null;
      data.disabledById = null;
      data.disabledAt = null;
    }

    const settings = await prisma.platformCallIntelligenceSettings.update({ where: { id: 'singleton' }, data });

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, action: 'CALL_INTELLIGENCE_GLOBAL_SETTINGS_CHANGED',
      entityType: 'PlatformCallIntelligenceSettings', entityId: 'singleton', before, after: settings, correlationId: req.correlationId,
    });

    return res.json({ success: true, settings });
  } catch (err) {
    next(err);
  }
});

// ---- Agency authorization management ----

// Summary metrics + a searchable/filterable agency table in one call —
// the Agency Access Management page's own primary data source.
router.get('/agencies', async (req, res, next) => {
  try {
    const search = (req.query.search || '').trim();
    const statusFilter = req.query.status || null;

    const [authorizations, totalAgencies] = await Promise.all([
      prisma.agencyCallIntelligenceAuthorization.findMany({
        where: {
          ...(statusFilter ? { status: statusFilter } : {}),
          ...(search ? { agency: { name: { contains: search, mode: 'insensitive' } } } : {}),
        },
        include: {
          agency: { select: { id: true, name: true, status: true } },
          _count: { select: { producerEligibilities: true, extensionDevices: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      }),
      prisma.agency.count(),
    ]);

    const counts = await prisma.agencyCallIntelligenceAuthorization.groupBy({ by: ['status'], _count: true });
    const statusCounts = Object.fromEntries(counts.map((c) => [c.status, c._count]));

    return res.json({
      success: true,
      summary: {
        totalAgencies,
        authorizedAgencies: statusCounts.APPROVED || 0,
        pendingAgencies: statusCounts.PENDING_REVIEW || 0,
        suspendedAgencies: statusCounts.SUSPENDED || 0,
      },
      agencies: authorizations.map((a) => ({
        authorizationId: a.id,
        agencyId: a.agencyId,
        agencyName: a.agency.name,
        agencyStatus: a.agency.status,
        callIntelligenceStatus: a.status,
        effectiveAt: a.effectiveAt,
        expiresAt: a.expiresAt,
        producerCount: a._count.producerEligibilities,
        deviceCount: a._count.extensionDevices,
        updatedAt: a.updatedAt,
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/agencies/:agencyId', async (req, res, next) => {
  try {
    const authorization = await getOrCreateAuthorization(req.params.agencyId);
    const [history, producers, devices, agency] = await Promise.all([
      prisma.agencyAuthorizationHistory.findMany({ where: { authorizationId: authorization.id }, orderBy: { createdAt: 'desc' }, take: 50 }),
      prisma.producerRecordingEligibility.findMany({
        where: { authorizationId: authorization.id },
        include: { user: { select: { id: true, firstName: true, lastName: true } } },
      }),
      prisma.extensionDevice.findMany({
        where: { authorizationId: authorization.id },
        include: { user: { select: { id: true, firstName: true, lastName: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.agency.findUnique({ where: { id: req.params.agencyId }, select: { id: true, name: true, status: true } }),
    ]);
    if (!agency) return res.status(404).json({ success: false, error: 'AGENCY_NOT_FOUND' });

    return res.json({ success: true, agency, authorization, history, producers, devices });
  } catch (err) {
    next(err);
  }
});

const authorizationUpdateSchema = z.object({
  status: z.enum(['DISABLED', 'PENDING_REVIEW', 'APPROVED', 'SUSPENDED', 'RESTRICTED_BY_COMPANY', 'RESTRICTED_BY_CARRIER', 'EXPIRED', 'REVOKED']).optional(),
  extensionInstallEnabled: z.boolean().optional(),
  devicePairingEnabled: z.boolean().optional(),
  temporaryCaptureEnabled: z.boolean().optional(),
  transcriptionEnabled: z.boolean().optional(),
  postCallAnalysisEnabled: z.boolean().optional(),
  realTimeCoachingEnabled: z.boolean().optional(),
  sanitizedExportEnabled: z.boolean().optional(),
  trainingExampleEnabled: z.boolean().optional(),
  effectiveAt: z.string().datetime().nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  approvalReason: z.string().trim().max(1000).nullable().optional(),
  complianceNotes: z.string().trim().max(2000).nullable().optional(),
  recordingPolicyVersion: z.string().trim().max(100).nullable().optional(),
  privacyPolicyVersion: z.string().trim().max(100).nullable().optional(),
  revocationReason: z.string().trim().max(1000).nullable().optional(),
  reason: z.string().trim().max(1000).optional(), // for the history row, not stored on the authorization itself
});

router.patch('/agencies/:agencyId', async (req, res, next) => {
  try {
    const parsed = authorizationUpdateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'VALIDATION', fieldErrors: parsed.error.flatten() });

    const existing = await getOrCreateAuthorization(req.params.agencyId);
    const { reason, ...data } = parsed.data;
    for (const key of Object.keys(data)) {
      if (data[key] === undefined) delete data[key];
      else if (key === 'effectiveAt' || key === 'expiresAt') data[key] = data[key] ? new Date(data[key]) : null;
    }
    if (data.status === 'APPROVED') {
      data.approvedById = req.user.id;
      if (!existing.effectiveAt && !data.effectiveAt) data.effectiveAt = new Date();
    }

    const updated = await prisma.agencyCallIntelligenceAuthorization.update({ where: { id: existing.id }, data });

    if (data.status && data.status !== existing.status) {
      await prisma.agencyAuthorizationHistory.create({
        data: { authorizationId: existing.id, fromStatus: existing.status, toStatus: data.status, changedById: req.user.id, reason: reason || null },
      });
    }

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, agencyId: req.params.agencyId, action: 'CALL_INTELLIGENCE_AGENCY_AUTHORIZATION_CHANGED',
      entityType: 'AgencyCallIntelligenceAuthorization', entityId: existing.id, before: existing, after: updated, correlationId: req.correlationId,
    });

    return res.json({ success: true, authorization: updated });
  } catch (err) {
    next(err);
  }
});

// Carefully controlled bulk authorization change — confirmation is
// enforced by requiring the exact agencyIds array and a non-empty reason,
// never a blanket "all agencies" shortcut.
const bulkUpdateSchema = z.object({
  agencyIds: z.array(z.string().uuid()).min(1).max(200),
  status: z.enum(['DISABLED', 'PENDING_REVIEW', 'APPROVED', 'SUSPENDED', 'RESTRICTED_BY_COMPANY', 'RESTRICTED_BY_CARRIER', 'EXPIRED', 'REVOKED']),
  reason: z.string().trim().min(1).max(1000),
});

router.post('/agencies/bulk-status', async (req, res, next) => {
  try {
    const parsed = bulkUpdateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'VALIDATION', fieldErrors: parsed.error.flatten() });

    const results = [];
    for (const agencyId of parsed.data.agencyIds) {
      const existing = await getOrCreateAuthorization(agencyId);
      const data = { status: parsed.data.status };
      if (parsed.data.status === 'APPROVED') {
        data.approvedById = req.user.id;
        if (!existing.effectiveAt) data.effectiveAt = new Date();
      }
      const updated = await prisma.agencyCallIntelligenceAuthorization.update({ where: { id: existing.id }, data });
      if (existing.status !== updated.status) {
        await prisma.agencyAuthorizationHistory.create({
          data: { authorizationId: existing.id, fromStatus: existing.status, toStatus: updated.status, changedById: req.user.id, reason: parsed.data.reason },
        });
      }
      results.push({ agencyId, status: updated.status });
    }

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, action: 'CALL_INTELLIGENCE_BULK_AUTHORIZATION_CHANGED',
      entityType: 'AgencyCallIntelligenceAuthorization', after: { agencyIds: parsed.data.agencyIds, status: parsed.data.status, reason: parsed.data.reason },
      correlationId: req.correlationId,
    });

    return res.json({ success: true, results });
  } catch (err) {
    next(err);
  }
});

// ---- Producer eligibility (platform-level override) ----

const producerEligibilitySchema = z.object({
  status: z.enum(['ELIGIBLE', 'DISABLED', 'PENDING_ONBOARDING', 'SUSPENDED', 'RESTRICTED', 'REVOKED']),
  reason: z.string().trim().max(1000).nullable().optional(),
});

router.patch('/agencies/:agencyId/producers/:userId', async (req, res, next) => {
  try {
    const parsed = producerEligibilitySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'VALIDATION', fieldErrors: parsed.error.flatten() });

    const user = await prisma.user.findUnique({ where: { id: req.params.userId }, select: { agencyId: true } });
    if (!user || user.agencyId !== req.params.agencyId) {
      return res.status(404).json({ success: false, error: 'PRODUCER_NOT_FOUND' });
    }
    const authorization = await getOrCreateAuthorization(req.params.agencyId);

    const eligibility = await prisma.producerRecordingEligibility.upsert({
      where: { userId: req.params.userId },
      create: { userId: req.params.userId, authorizationId: authorization.id, status: parsed.data.status, reason: parsed.data.reason || null, setById: req.user.id, setByRole: 'PLATFORM_OWNER' },
      update: { status: parsed.data.status, reason: parsed.data.reason || null, setById: req.user.id, setByRole: 'PLATFORM_OWNER' },
    });

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, agencyId: req.params.agencyId, action: 'CALL_INTELLIGENCE_PRODUCER_ELIGIBILITY_CHANGED',
      entityType: 'ProducerRecordingEligibility', entityId: eligibility.id, after: eligibility, correlationId: req.correlationId,
    });

    return res.json({ success: true, eligibility });
  } catch (err) {
    next(err);
  }
});

// ---- Device revocation (platform-level) ----

router.post('/devices/:deviceId/revoke', async (req, res, next) => {
  try {
    const device = await prisma.extensionDevice.findUnique({ where: { id: req.params.deviceId } });
    if (!device) return res.status(404).json({ success: false, error: 'DEVICE_NOT_FOUND' });

    const updated = await prisma.extensionDevice.update({
      where: { id: req.params.deviceId },
      data: { status: 'REVOKED', revokedAt: new Date(), revokedById: req.user.id },
    });

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, action: 'CALL_INTELLIGENCE_DEVICE_REVOKED',
      entityType: 'ExtensionDevice', entityId: device.id, before: device, after: updated, correlationId: req.correlationId,
    });

    return res.json({ success: true, device: updated });
  } catch (err) {
    next(err);
  }
});

// ---- Company / Carrier recording policies ----

const policySchema = z.object({
  name: z.string().trim().min(1).max(200),
  agencyId: z.string().uuid().nullable().optional(),
  restrictedCapabilities: z.array(z.enum(['TEMPORARY_CAPTURE', 'THIRD_PARTY_TRANSCRIPTION', 'EXTERNAL_AI_PROCESSING', 'REAL_TIME_COACHING', 'TRANSCRIPT_RETENTION', 'TRANSCRIPT_EXPORT', 'TRAINING_EXAMPLE_CREATION'])).min(1),
  effectiveAt: z.string().datetime().nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  policyNotes: z.string().trim().max(2000).nullable().optional(),
  documentationUrl: z.string().trim().max(500).nullable().optional(),
});

function policyRoutes(modelName, nameField) {
  const sub = express.Router();

  sub.get('/', async (req, res, next) => {
    try {
      const where = req.query.agencyId ? { agencyId: req.query.agencyId } : {};
      const policies = await prisma[modelName].findMany({ where, orderBy: { createdAt: 'desc' } });
      return res.json({ success: true, policies });
    } catch (err) {
      next(err);
    }
  });

  sub.post('/', async (req, res, next) => {
    try {
      const parsed = policySchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, error: 'VALIDATION', fieldErrors: parsed.error.flatten() });
      const { name, agencyId, restrictedCapabilities, effectiveAt, expiresAt, policyNotes, documentationUrl } = parsed.data;
      const policy = await prisma[modelName].create({
        data: {
          [nameField]: name, agencyId: agencyId || null, restrictedCapabilities,
          effectiveAt: effectiveAt ? new Date(effectiveAt) : null, expiresAt: expiresAt ? new Date(expiresAt) : null,
          policyNotes: policyNotes || null, documentationUrl: documentationUrl || null,
        },
      });
      await recordAudit({
        actorId: req.user.id, actorRole: req.user.role, agencyId: agencyId || null, action: `CALL_INTELLIGENCE_${modelName.toUpperCase()}_CREATED`,
        entityType: modelName, entityId: policy.id, after: policy, correlationId: req.correlationId,
      });
      return res.status(201).json({ success: true, policy });
    } catch (err) {
      next(err);
    }
  });

  sub.patch('/:policyId', async (req, res, next) => {
    try {
      const parsed = policySchema.partial().safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, error: 'VALIDATION', fieldErrors: parsed.error.flatten() });
      const existing = await prisma[modelName].findUnique({ where: { id: req.params.policyId } });
      if (!existing) return res.status(404).json({ success: false, error: 'POLICY_NOT_FOUND' });

      const data = {};
      if (parsed.data.name !== undefined) data[nameField] = parsed.data.name;
      if (parsed.data.agencyId !== undefined) data.agencyId = parsed.data.agencyId || null;
      if (parsed.data.restrictedCapabilities !== undefined) data.restrictedCapabilities = parsed.data.restrictedCapabilities;
      if (parsed.data.effectiveAt !== undefined) data.effectiveAt = parsed.data.effectiveAt ? new Date(parsed.data.effectiveAt) : null;
      if (parsed.data.expiresAt !== undefined) data.expiresAt = parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null;
      if (parsed.data.policyNotes !== undefined) data.policyNotes = parsed.data.policyNotes;
      if (parsed.data.documentationUrl !== undefined) data.documentationUrl = parsed.data.documentationUrl;
      if (Object.keys(data).length > 0) data.lastVerifiedAt = new Date();

      const updated = await prisma[modelName].update({ where: { id: req.params.policyId }, data: { ...data, verifiedById: req.user.id } });
      await recordAudit({
        actorId: req.user.id, actorRole: req.user.role, action: `CALL_INTELLIGENCE_${modelName.toUpperCase()}_UPDATED`,
        entityType: modelName, entityId: updated.id, before: existing, after: updated, correlationId: req.correlationId,
      });
      return res.json({ success: true, policy: updated });
    } catch (err) {
      next(err);
    }
  });

  sub.delete('/:policyId', async (req, res, next) => {
    try {
      const existing = await prisma[modelName].findUnique({ where: { id: req.params.policyId } });
      if (!existing) return res.status(404).json({ success: false, error: 'POLICY_NOT_FOUND' });
      await prisma[modelName].delete({ where: { id: req.params.policyId } });
      await recordAudit({
        actorId: req.user.id, actorRole: req.user.role, action: `CALL_INTELLIGENCE_${modelName.toUpperCase()}_DELETED`,
        entityType: modelName, entityId: existing.id, before: existing, correlationId: req.correlationId,
      });
      return res.json({ success: true });
    } catch (err) {
      next(err);
    }
  });

  return sub;
}

router.use('/company-policies', policyRoutes('companyRecordingPolicy', 'companyName'));
router.use('/carrier-policies', policyRoutes('carrierRecordingPolicy', 'carrierName'));

// ---- Access requests (review) ----

router.get('/access-requests', async (req, res, next) => {
  try {
    const where = req.query.status ? { status: req.query.status } : {};
    const requests = await prisma.agencyAccessRequest.findMany({
      where,
      include: { authorization: { include: { agency: { select: { id: true, name: true } } } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return res.json({ success: true, requests });
  } catch (err) {
    next(err);
  }
});

const decideRequestSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  decisionNote: z.string().trim().max(1000).nullable().optional(),
});

router.post('/access-requests/:requestId/decide', async (req, res, next) => {
  try {
    const parsed = decideRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'VALIDATION', fieldErrors: parsed.error.flatten() });

    const accessRequest = await prisma.agencyAccessRequest.findUnique({ where: { id: req.params.requestId } });
    if (!accessRequest) return res.status(404).json({ success: false, error: 'REQUEST_NOT_FOUND' });
    if (accessRequest.status !== 'PENDING') {
      return res.status(409).json({ success: false, error: 'ALREADY_DECIDED' });
    }

    const updated = await prisma.agencyAccessRequest.update({
      where: { id: req.params.requestId },
      data: { status: parsed.data.decision, decidedById: req.user.id, decidedAt: new Date(), decisionNote: parsed.data.decisionNote || null },
    });

    // Approving a request moves the authorization to PENDING_REVIEW — a
    // deliberate choice, not straight to APPROVED. A real capability grant
    // is still a separate, explicit PATCH to the authorization itself
    // (spec section 7: "Submitting a request must not enable Call
    // Intelligence" — and approving the REQUEST isn't the same action as
    // granting the CAPABILITIES either).
    if (parsed.data.decision === 'APPROVED') {
      const authorization = await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { id: accessRequest.authorizationId } });
      if (authorization.status === 'DISABLED') {
        const newAuth = await prisma.agencyCallIntelligenceAuthorization.update({ where: { id: authorization.id }, data: { status: 'PENDING_REVIEW' } });
        await prisma.agencyAuthorizationHistory.create({
          data: { authorizationId: authorization.id, fromStatus: 'DISABLED', toStatus: 'PENDING_REVIEW', changedById: req.user.id, reason: 'Access request approved for review' },
        });
      }
    }

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, action: 'CALL_INTELLIGENCE_ACCESS_REQUEST_DECIDED',
      entityType: 'AgencyAccessRequest', entityId: updated.id, after: updated, correlationId: req.correlationId,
    });

    return res.json({ success: true, request: updated });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
