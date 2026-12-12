// Device pairing for the Call Intelligence Chrome extension — two routes
// with deliberately different authentication, because they run in two
// different places:
//
//  - POST /pairing-code runs INSIDE the webapp, session-authenticated —
//    a producer generates a short, human-typeable code to enter into the
//    extension's popup.
//  - POST /redeem runs from the EXTENSION itself, which has no access to
//    the webapp's session cookie at all (a different origin,
//    chrome-extension://<id>) — it exchanges that code for the
//    extension's own persistent bearer credential (see
//    lib/extensionDeviceAuth.js), which every later extension API call
//    (routes/extensionCapture.js) authenticates with instead.
const express = require('express');
const { z } = require('zod');
const { prisma } = require('../lib/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { recordAudit } = require('../lib/audit');
const { evaluate, getOrCreateAuthorization } = require('../lib/callIntelligenceAuth');
const { generatePairingCode, hashPairingCode, generateDeviceCredential } = require('../lib/extensionDeviceAuth');

const router = express.Router();
const PAIRING_CODE_TTL_MINUTES = 10;

// Call Intelligence is Platform-Owner-only now — the producer-facing
// pairing page that called this route is hidden entirely, so producers can
// no longer generate a pairing code for a new device through it either.
router.post('/pairing-code', requireAuth, requireRole('PLATFORM_OWNER'), async (req, res, next) => {
  try {
    if (!req.user.agencyId) return res.status(400).json({ success: false, error: 'AGENCY_REQUIRED' });

    // Deny-by-default even for generating a code — devicePairingEnabled
    // must itself be granted before a producer can start pairing a new
    // device at all, the same gate chain every other capability goes
    // through (lib/callIntelligenceAuth.js's evaluate()).
    const evaluation = await evaluate({ agencyId: req.user.agencyId, userId: req.user.id, capability: 'devicePairingEnabled' });
    if (!evaluation.allowed) {
      return res.status(403).json({ success: false, error: 'NOT_AUTHORIZED', message: evaluation.reason });
    }

    const authorization = await getOrCreateAuthorization(req.user.agencyId);
    const code = generatePairingCode();

    // One pending pairing attempt per producer at a time — generating a
    // new code invalidates any still-outstanding one rather than letting
    // several valid codes for the same person pile up. An already-ACTIVE
    // device (a different, already-paired browser) is untouched.
    await prisma.extensionDevice.deleteMany({ where: { userId: req.user.id, status: 'PENDING_PAIRING' } });

    const device = await prisma.extensionDevice.create({
      data: {
        userId: req.user.id,
        authorizationId: authorization.id,
        status: 'PENDING_PAIRING',
        pairingCodeHash: hashPairingCode(code),
        pairingCodeExpiresAt: new Date(Date.now() + PAIRING_CODE_TTL_MINUTES * 60 * 1000),
      },
    });

    await recordAudit({
      actorId: req.user.id, actorRole: req.user.role, agencyId: req.user.agencyId,
      action: 'CALL_INTELLIGENCE_PAIRING_CODE_GENERATED', entityType: 'ExtensionDevice', entityId: device.id,
      correlationId: req.correlationId,
    });

    return res.status(201).json({ success: true, pairingCode: code, expiresAt: device.pairingCodeExpiresAt });
  } catch (err) {
    next(err);
  }
});

const redeemSchema = z.object({
  pairingCode: z.string().trim().min(4).max(20),
  deviceFingerprint: z.string().trim().min(8).max(200),
  extensionVersion: z.string().trim().max(50).optional(),
});

router.post('/redeem', async (req, res, next) => {
  try {
    const parsed = redeemSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'VALIDATION', fieldErrors: parsed.error.flatten() });

    const codeHash = hashPairingCode(parsed.data.pairingCode);
    const device = await prisma.extensionDevice.findFirst({
      where: { status: 'PENDING_PAIRING', pairingCodeHash: codeHash, pairingCodeExpiresAt: { gt: new Date() } },
    });
    if (!device) {
      return res.status(401).json({
        success: false, error: 'INVALID_OR_EXPIRED_CODE',
        message: 'This pairing code is invalid or has expired. Generate a new one and try again.',
      });
    }

    // A deviceFingerprint already in use by a different device must
    // never be silently reassigned — collide honestly instead (extremely
    // unlikely given it's a random, high-entropy, client-generated id,
    // but the uniqueness constraint is real and must be respected).
    const existingFingerprint = await prisma.extensionDevice.findUnique({ where: { deviceFingerprint: parsed.data.deviceFingerprint } });
    if (existingFingerprint && existingFingerprint.id !== device.id) {
      return res.status(409).json({ success: false, error: 'DEVICE_FINGERPRINT_IN_USE', message: 'This browser install is already paired to an account.' });
    }

    const credential = generateDeviceCredential();
    const updated = await prisma.extensionDevice.update({
      where: { id: device.id },
      data: {
        status: 'ACTIVE',
        deviceFingerprint: parsed.data.deviceFingerprint,
        extensionVersion: parsed.data.extensionVersion || null,
        pairedAt: new Date(),
        lastSeenAt: new Date(),
        pairingCodeHash: null,
        pairingCodeExpiresAt: null,
        credentialPrefix: credential.prefix,
        credentialSecretHash: credential.secretHash,
      },
      include: { authorization: { select: { agencyId: true } } },
    });

    await recordAudit({
      actorId: device.userId, actorRole: 'PRODUCER', agencyId: updated.authorization.agencyId,
      action: 'CALL_INTELLIGENCE_DEVICE_PAIRED', entityType: 'ExtensionDevice', entityId: device.id,
      correlationId: req.correlationId,
    });

    // The raw token is returned exactly once — the extension must store
    // it (chrome.storage.local) and never gets it back again. Losing it
    // means re-pairing, same recovery story as a lost vendor API key.
    return res.json({ success: true, deviceToken: credential.rawToken, agencyId: updated.authorization.agencyId });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
