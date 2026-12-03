// Centralized, deny-by-default Call Intelligence authorization — the one
// evaluation entrypoint every enforcement point in this feature calls
// (extension pairing, capture start, transcription, analysis, exports,
// training-example creation). Never duplicate this chain inline in a
// route; call evaluate() and act on its result.
//
// Implements the applicable checks from the gate chain (global platform
// status -> agency approval+expiry -> company/carrier restrictions ->
// agency capability permission -> producer eligibility -> verified
// membership -> device authorization -> required consent). Two items from
// that chain are explicitly NOT implemented here, documented rather than
// silently skipped:
//   - Per-call company/carrier identification: which carrier a live call
//     concerns isn't knowable before it's transcribed. This evaluates
//     only agency-level and company-name-matched policies already on
//     file for the agency, not the specific carrier a given call turns
//     out to be about. A true per-call carrier check (spec section 8's
//     "if the carrier can't be determined, fail closed") is a capture-
//     time extension concern for a later phase, not a gap in this file.
//   - Privacy-infrastructure/destruction-readiness health checks (spec
//     section 9, items 14-15): the cleanup/destruction-verification
//     service these would check doesn't exist yet (Phase 3). Once it
//     does, this evaluate() must also deny new capture when that
//     service reports unhealthy — tracked as a Phase 3 follow-up, not
//     silently assumed healthy.
const { prisma } = require('./db');

const CAPABILITIES = [
  'extensionInstallEnabled',
  'devicePairingEnabled',
  'temporaryCaptureEnabled',
  'transcriptionEnabled',
  'postCallAnalysisEnabled',
  'realTimeCoachingEnabled',
  'sanitizedExportEnabled',
  'trainingExampleEnabled',
];

// Status values that can ever permit any capability. Every other status
// (DISABLED, PENDING_REVIEW, SUSPENDED, RESTRICTED_BY_COMPANY,
// RESTRICTED_BY_CARRIER, EXPIRED, REVOKED) denies everything.
const PERMITTING_STATUSES = new Set(['APPROVED']);

async function getOrCreateAuthorization(agencyId) {
  const existing = await prisma.agencyCallIntelligenceAuthorization.findUnique({ where: { agencyId } });
  if (existing) return existing;
  // Lazily created at DISABLED — never APPROVED, and never created proactively
  // for every agency by a migration/seed (spec section 4.1).
  return prisma.agencyCallIntelligenceAuthorization.create({ data: { agencyId, status: 'DISABLED' } });
}

async function getGlobalSettings() {
  const existing = await prisma.platformCallIntelligenceSettings.findUnique({ where: { id: 'singleton' } });
  if (existing) return existing;
  return prisma.platformCallIntelligenceSettings.create({ data: { id: 'singleton' } });
}

function deny(reason, extra = {}) {
  return { allowed: false, reason, ...extra };
}

// { agencyId, userId, capability, deviceFingerprint?, consentConfirmed? }
// -> { allowed, reason?, authorization?, producerEligibility?, device? }
async function evaluate({ agencyId, userId, capability, deviceFingerprint, consentConfirmed }) {
  if (!CAPABILITIES.includes(capability)) {
    return deny(`Unknown capability "${capability}".`);
  }
  if (!agencyId) {
    return deny('No agency on this account.');
  }

  // 1. Global platform status — overrides everything else.
  const globalSettings = await getGlobalSettings();
  if (!globalSettings.enabled) {
    return deny('Call Intelligence is currently disabled platform-wide.');
  }

  // 2 & 3. Agency approval status + effective/expiration dates.
  const authorization = await getOrCreateAuthorization(agencyId);
  if (!PERMITTING_STATUSES.has(authorization.status)) {
    return deny(`This agency's Call Intelligence authorization is ${authorization.status}.`, { authorization });
  }
  const now = new Date();
  if (authorization.effectiveAt && authorization.effectiveAt > now) {
    return deny('This agency\'s Call Intelligence authorization is not yet effective.', { authorization });
  }
  if (authorization.expiresAt && authorization.expiresAt <= now) {
    return deny('This agency\'s Call Intelligence authorization has expired.', { authorization });
  }

  // 4. Company/carrier restrictions already on file for this agency —
  // see the file-level comment on the per-call-carrier limitation.
  const restrictionType = CAPABILITY_TO_RESTRICTION[capability];
  if (restrictionType) {
    const [companyPolicies, carrierPolicies] = await Promise.all([
      prisma.companyRecordingPolicy.findMany({ where: { agencyId, restrictedCapabilities: { has: restrictionType } } }),
      prisma.carrierRecordingPolicy.findMany({ where: { agencyId, restrictedCapabilities: { has: restrictionType } } }),
    ]);
    const activeRestriction = [...companyPolicies, ...carrierPolicies].find(
      (p) => (!p.effectiveAt || p.effectiveAt <= now) && (!p.expiresAt || p.expiresAt > now)
    );
    if (activeRestriction) {
      return deny(
        `Restricted by ${activeRestriction.companyName ? 'company' : 'carrier'} policy: ${activeRestriction.companyName || activeRestriction.carrierName}.`,
        { authorization }
      );
    }
  }

  // 5. Agency capability permission.
  if (!authorization[capability]) {
    return deny(`This agency does not have "${capability}" enabled.`, { authorization });
  }

  // 7 & 8. Producer eligibility + verified agency membership. Only
  // user-scoped capabilities need this (devicePairingEnabled and later
  // ones); extensionInstallEnabled is checked without a specific userId
  // by callers that only want to know whether to show the install button
  // at all (userId omitted is valid for that one capability only).
  let producerEligibility = null;
  if (userId) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { agencyId: true, role: true } });
    if (!user || user.agencyId !== agencyId) {
      return deny('Verified agency membership does not match.', { authorization });
    }
    producerEligibility = await prisma.producerRecordingEligibility.findUnique({ where: { userId } });
    const eligibilityStatus = producerEligibility?.status || 'PENDING_ONBOARDING';
    if (eligibilityStatus !== 'ELIGIBLE') {
      return deny(`This producer's recording eligibility is ${eligibilityStatus}.`, { authorization, producerEligibility });
    }
  } else if (capability !== 'extensionInstallEnabled') {
    return deny('No producer specified for a capability that requires one.');
  }

  // 10. Extension device authorization — only capabilities that actually
  // touch a paired device need this.
  let device = null;
  if (DEVICE_SCOPED_CAPABILITIES.has(capability)) {
    if (!deviceFingerprint) {
      return deny('No device specified for a capability that requires a paired device.', { authorization, producerEligibility });
    }
    device = await prisma.extensionDevice.findUnique({ where: { deviceFingerprint } });
    if (!device || device.userId !== userId || device.authorizationId !== authorization.id) {
      return deny('Device is not paired to this account.', { authorization, producerEligibility });
    }
    if (device.status !== 'ACTIVE') {
      return deny(`Device is ${device.status}.`, { authorization, producerEligibility, device });
    }
  }

  // 12. Required participant consent — only capture itself requires an
  // explicit, per-session confirmation; reading already-captured data
  // (analysis, exports) does not re-require it.
  if (capability === 'temporaryCaptureEnabled' && !consentConfirmed) {
    return deny('Required participant consent has not been confirmed for this session.', { authorization, producerEligibility, device });
  }

  return { allowed: true, authorization, producerEligibility, device };
}

const CAPABILITY_TO_RESTRICTION = {
  temporaryCaptureEnabled: 'TEMPORARY_CAPTURE',
  transcriptionEnabled: 'THIRD_PARTY_TRANSCRIPTION',
  postCallAnalysisEnabled: 'EXTERNAL_AI_PROCESSING',
  realTimeCoachingEnabled: 'REAL_TIME_COACHING',
  sanitizedExportEnabled: 'TRANSCRIPT_EXPORT',
  trainingExampleEnabled: 'TRAINING_EXAMPLE_CREATION',
};

const DEVICE_SCOPED_CAPABILITIES = new Set(['temporaryCaptureEnabled', 'realTimeCoachingEnabled']);

module.exports = { evaluate, getOrCreateAuthorization, getGlobalSettings, CAPABILITIES };
