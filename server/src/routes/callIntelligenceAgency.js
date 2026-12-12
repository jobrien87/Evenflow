// Agency-owner-facing Call Intelligence routes: viewing the agency's own
// authorization status, submitting/viewing access requests, and managing
// producer eligibility + device pairing within what the platform already
// allows. Platform-wide settings, agency authorization status/capability
// grants, company/carrier policy authorship, and device revocation
// platform-wide all stay exclusively in routes/callIntelligenceAdmin.js —
// this file can never loosen a platform/company/carrier restriction, only
// work inside whatever room those already leave.
const express = require('express');
const { z } = require('zod');
const { prisma } = require('../lib/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { recordAudit } = require('../lib/audit');
const { getOrCreateAuthorization, getGlobalSettings } = require('../lib/callIntelligenceAuth');
const { notifyUser } = require('../lib/notifications');

const router = express.Router();
router.use(requireAuth);
// Call Intelligence is Platform-Owner-only now — the Extension Management
// Center page that called this router is hidden from agency owners/managers
// entirely, so this router no longer needs to serve them either.
router.use(requireRole('PLATFORM_OWNER'));

// A producer eligibility status a Platform Owner (or a company/carrier
// policy violation) already set — an agency owner can never move a
// producer out of one of these themselves.
const PLATFORM_LOCKED_PRODUCER_STATUSES = new Set(['SUSPENDED', 'RESTRICTED', 'REVOKED']);

// Everything the agency owner's Extension Management Center page needs in
// one call: the agency's own authorization + capabilities, its producer
// roster joined against eligibility/device state, the company/carrier
// policies that apply to it (agency-specific or platform-wide), and its
// own access-request history.
router.get('/status', async (req, res, next) => {
  try {
    const agencyId = req.user.agencyId;
    const [globalSettings, authorization] = await Promise.all([
      getGlobalSettings(),
      getOrCreateAuthorization(agencyId),
    ]);

    const [producers, eligibilities, devices, companyPolicies, carrierPolicies, requests] = await Promise.all([
      prisma.user.findMany({ where: { agencyId, role: 'PRODUCER', status: 'ACTIVE' }, select: { id: true, firstName: true, lastName: true }, orderBy: { firstName: 'asc' } }),
      prisma.producerRecordingEligibility.findMany({ where: { authorizationId: authorization.id } }),
      prisma.extensionDevice.findMany({
        where: { authorizationId: authorization.id },
        include: { user: { select: { id: true, firstName: true, lastName: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.companyRecordingPolicy.findMany({ where: { OR: [{ agencyId }, { agencyId: null }] } }),
      prisma.carrierRecordingPolicy.findMany({ where: { OR: [{ agencyId }, { agencyId: null }] } }),
      prisma.agencyAccessRequest.findMany({ where: { authorizationId: authorization.id }, orderBy: { createdAt: 'desc' }, take: 20 }),
    ]);

    const eligibilityByUserId = Object.fromEntries(eligibilities.map((e) => [e.userId, e]));
    const roster = producers.map((p) => ({
      userId: p.id,
      firstName: p.firstName,
      lastName: p.lastName,
      eligibility: eligibilityByUserId[p.id] || null,
      devices: devices.filter((d) => d.userId === p.id),
    }));

    return res.json({
      success: true,
      globalEnabled: globalSettings.enabled,
      accessRequestsOpen: globalSettings.accessRequestsOpen,
      authorization,
      roster,
      devices,
      companyPolicies,
      carrierPolicies,
      accessRequests: requests,
    });
  } catch (err) {
    next(err);
  }
});

const accessRequestSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
  companyAffiliation: z.string().trim().max(200).nullable().optional(),
  carrierAffiliation: z.string().trim().max(200).nullable().optional(),
  intendedUse: z.string().trim().max(1000).nullable().optional(),
  complianceContact: z.string().trim().max(300).nullable().optional(),
  policiesReviewed: z.boolean(),
});

// Submitting a request never changes the agency's authorization status by
// itself — it only creates a row a Platform Owner reviews (see
// routes/callIntelligenceAdmin.js's access-request decide route).
router.post('/access-requests', async (req, res, next) => {
  try {
    const parsed = accessRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'VALIDATION', fieldErrors: parsed.error.flatten() });
    if (!parsed.data.policiesReviewed) {
      return res.status(400).json({ success: false, error: 'POLICIES_NOT_REVIEWED', message: "Confirm you've reviewed the applicable recording policies before submitting." });
    }

    const globalSettings = await getGlobalSettings();
    if (!globalSettings.accessRequestsOpen) {
      return res.status(403).json({ success: false, error: 'ACCESS_REQUESTS_CLOSED', message: 'The platform is not accepting new Call Intelligence access requests right now.' });
    }

    const authorization = await getOrCreateAuthorization(req.user.agencyId);
    const existingPending = await prisma.agencyAccessRequest.findFirst({ where: { authorizationId: authorization.id, status: 'PENDING' } });
    if (existingPending) {
      return res.status(409).json({ success: false, error: 'ALREADY_PENDING', message: 'There is already a pending access request for this agency.' });
    }

    const accessRequest = await prisma.agencyAccessRequest.create({
      data: { authorizationId: authorization.id, requestedById: req.user.id, ...parsed.data },
    });

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, agencyId: req.user.agencyId, action: 'CALL_INTELLIGENCE_ACCESS_REQUEST_SUBMITTED',
      entityType: 'AgencyAccessRequest', entityId: accessRequest.id, after: accessRequest, correlationId: req.correlationId,
    });

    return res.status(201).json({ success: true, request: accessRequest });
  } catch (err) {
    next(err);
  }
});

router.get('/access-requests', async (req, res, next) => {
  try {
    const authorization = await getOrCreateAuthorization(req.user.agencyId);
    const requests = await prisma.agencyAccessRequest.findMany({ where: { authorizationId: authorization.id }, orderBy: { createdAt: 'desc' }, take: 50 });
    return res.json({ success: true, requests });
  } catch (err) {
    next(err);
  }
});

const producerEligibilitySchema = z.object({
  status: z.enum(['ELIGIBLE', 'DISABLED']),
  reason: z.string().trim().max(1000).nullable().optional(),
});

router.patch('/producers/:userId', async (req, res, next) => {
  try {
    const parsed = producerEligibilitySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'VALIDATION', fieldErrors: parsed.error.flatten() });

    const producer = await prisma.user.findUnique({ where: { id: req.params.userId }, select: { agencyId: true, role: true } });
    if (!producer || producer.agencyId !== req.user.agencyId || producer.role !== 'PRODUCER') {
      return res.status(404).json({ success: false, error: 'PRODUCER_NOT_FOUND' });
    }

    const authorization = await getOrCreateAuthorization(req.user.agencyId);
    const existing = await prisma.producerRecordingEligibility.findUnique({ where: { userId: req.params.userId } });
    if (existing && PLATFORM_LOCKED_PRODUCER_STATUSES.has(existing.status)) {
      return res.status(403).json({
        success: false, error: 'PLATFORM_LOCKED',
        message: `This producer's recording eligibility was set to ${existing.status} by the platform and can't be changed here.`,
      });
    }

    const eligibility = await prisma.producerRecordingEligibility.upsert({
      where: { userId: req.params.userId },
      create: { userId: req.params.userId, authorizationId: authorization.id, status: parsed.data.status, reason: parsed.data.reason || null, setById: req.user.id, setByRole: req.user.role },
      update: { status: parsed.data.status, reason: parsed.data.reason || null, setById: req.user.id, setByRole: req.user.role },
    });

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, agencyId: req.user.agencyId, action: 'CALL_INTELLIGENCE_PRODUCER_ELIGIBILITY_CHANGED',
      entityType: 'ProducerRecordingEligibility', entityId: eligibility.id, after: eligibility, correlationId: req.correlationId,
    });

    return res.json({ success: true, eligibility });
  } catch (err) {
    next(err);
  }
});

router.post('/producers/:userId/remind', async (req, res, next) => {
  try {
    const producer = await prisma.user.findUnique({ where: { id: req.params.userId }, select: { id: true, agencyId: true, role: true } });
    if (!producer || producer.agencyId !== req.user.agencyId || producer.role !== 'PRODUCER') {
      return res.status(404).json({ success: false, error: 'PRODUCER_NOT_FOUND' });
    }
    await notifyUser({
      userId: producer.id,
      agencyId: req.user.agencyId,
      type: 'call_intelligence.pairing_reminder',
      severity: 'INFO',
      title: 'Finish setting up EvenFlow Call Intelligence',
      body: 'Your agency owner is asking you to install and pair the EvenFlow Call Intelligence extension.',
      relatedEntityType: 'User',
      relatedEntityId: producer.id,
    });
    return res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

router.post('/devices/:deviceId/revoke', async (req, res, next) => {
  try {
    const device = await prisma.extensionDevice.findUnique({ where: { id: req.params.deviceId }, include: { authorization: true } });
    if (!device || device.authorization.agencyId !== req.user.agencyId) {
      return res.status(404).json({ success: false, error: 'DEVICE_NOT_FOUND' });
    }
    const updated = await prisma.extensionDevice.update({
      where: { id: req.params.deviceId },
      data: { status: 'REVOKED', revokedAt: new Date(), revokedById: req.user.id },
    });
    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, agencyId: req.user.agencyId, action: 'CALL_INTELLIGENCE_DEVICE_REVOKED',
      entityType: 'ExtensionDevice', entityId: device.id, before: device, after: updated, correlationId: req.correlationId,
    });
    return res.json({ success: true, device: updated });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
