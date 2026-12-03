// The Call Intelligence Chrome extension's own API surface — device-
// credential-authenticated (middleware/extensionDeviceAuth.js), never
// session-cookie-authenticated, since the extension's background/
// offscreen context can't carry the webapp's session cookie at all.
//
// POST /calls deliberately reuses the EXISTING Call pipeline
// (jobs/callProcessing.js) rather than building a parallel one — it only
// differs from routes/calls.js's own POST / in how the caller
// authenticates and in requiring an explicit, per-upload consent
// confirmation (capture itself, not just analysis, needs it — see
// lib/callIntelligenceAuth.js's evaluate()).
const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const { prisma } = require('../lib/db');
const { requireExtensionDevice } = require('../middleware/extensionDeviceAuth');
const { recordAudit } = require('../lib/audit');
const { save } = require('../lib/storage');
const { validateAudioUpload } = require('../lib/fileValidation');
const { enqueueCallProcessing } = require('../jobs/callProcessing');
const { evaluate } = require('../lib/callIntelligenceAuth');

const router = express.Router();
router.use(requireExtensionDevice);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 500 * 1024 * 1024 } });

// Lets the extension's popup decide whether to even show a "Start
// Capture" control. Never the final word — POST /calls below
// re-evaluates for real at the moment capture actually ends and is
// uploaded, the same way every other enforcement point in this feature
// calls evaluate() itself rather than trusting an earlier check.
router.get('/status', async (req, res, next) => {
  try {
    const evaluation = await evaluate({
      agencyId: req.extensionUser.agencyId,
      userId: req.extensionUser.id,
      capability: 'temporaryCaptureEnabled',
      deviceFingerprint: req.device.deviceFingerprint,
      consentConfirmed: true,
    });
    return res.json({ success: true, allowed: evaluation.allowed, reason: evaluation.allowed ? null : evaluation.reason });
  } catch (err) {
    next(err);
  }
});

const uploadMetaSchema = z.object({
  consentConfirmed: z.union([z.literal('true'), z.literal(true)]),
  leadId: z.string().uuid().optional(),
});

router.post('/calls', upload.single('recording'), async (req, res, next) => {
  try {
    const parsed = uploadMetaSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: 'VALIDATION', message: 'Participant consent must be explicitly confirmed before a capture can be uploaded.' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'VALIDATION', message: 'No file uploaded (expected multipart field "recording").' });
    }

    const evaluation = await evaluate({
      agencyId: req.extensionUser.agencyId,
      userId: req.extensionUser.id,
      capability: 'temporaryCaptureEnabled',
      deviceFingerprint: req.device.deviceFingerprint,
      consentConfirmed: true,
    });
    if (!evaluation.allowed) {
      return res.status(403).json({ success: false, error: 'NOT_AUTHORIZED', message: evaluation.reason });
    }

    let leadId = null;
    if (parsed.data.leadId) {
      const lead = await prisma.lead.findUnique({ where: { id: parsed.data.leadId }, select: { agencyId: true } });
      if (!lead || lead.agencyId !== req.extensionUser.agencyId) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'leadId does not belong to your agency.' });
      }
      leadId = parsed.data.leadId;
    }

    const validation = validateAudioUpload(req.file.buffer);
    if (!validation.valid) {
      return res.status(400).json({ success: false, error: 'INVALID_FILE', message: validation.reason });
    }

    let storageKey;
    try {
      storageKey = await save(req.file.buffer, req.file.originalname || 'capture.webm');
    } catch (err) {
      console.error(`[extensionCapture] recording storage failed correlationId=${req.correlationId}`, err);
      return res.status(500).json({ success: false, error: 'STORAGE_ERROR', message: 'Failed to store the uploaded recording. Please try again.' });
    }

    const call = await prisma.call.create({
      data: {
        agencyId: req.extensionUser.agencyId,
        uploadedById: req.extensionUser.id,
        leadId,
        source: 'BROWSER_EXTENSION',
        filename: req.file.originalname || 'capture.webm',
        storageKey,
        mimeType: validation.detectedType,
        fileSizeBytes: req.file.buffer.length,
        status: 'UPLOADED',
      },
    });

    await recordAudit({
      actorId: req.extensionUser.id, actorRole: req.extensionUser.role, agencyId: req.extensionUser.agencyId,
      action: 'call.uploaded_from_extension', entityType: 'Call', entityId: call.id,
      after: { filename: call.filename, deviceId: req.device.id }, correlationId: req.correlationId,
    });

    enqueueCallProcessing(call.id);

    return res.status(201).json({ success: true, callId: call.id });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
