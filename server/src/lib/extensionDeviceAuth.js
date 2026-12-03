// Extension device credentials: the persistent bearer token a paired
// Chrome extension install authenticates every API call with, since its
// background/offscreen execution context has no access to the webapp's
// session cookie at all (a different origin entirely —
// chrome-extension://<id>, not this app's own domain). Same
// prefix+secretHash pattern as lib/vendorAuth.js's VendorCredential: a
// plaintext prefix for fast indexed lookup, the raw secret never stored
// anywhere, only its SHA-256 hash — shown to the extension exactly once,
// at successful pairing-code redemption.
const crypto = require('crypto');

function generateDeviceCredential() {
  const prefix = crypto.randomBytes(6).toString('hex');
  const secret = crypto.randomBytes(24).toString('hex');
  const rawToken = `evfext_${prefix}.${secret}`;
  return { prefix, secret, rawToken, secretHash: hashSecret(secret) };
}

function hashSecret(secret) {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function parseDeviceToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const withoutLabel = rawToken.startsWith('evfext_') ? rawToken.slice('evfext_'.length) : rawToken;
  const [prefix, secret] = withoutLabel.split('.');
  if (!prefix || !secret) return null;
  return { prefix, secret };
}

// A short, human-typeable pairing code — shown once in the webapp (by the
// producer generating it), typed into the extension's popup. Distinct
// from the long-lived device credential above: single-use, short-lived
// (see routes/callIntelligenceDevicePairing.js's expiry), and never
// itself usable as an API credential. No 0/O/1/I in the alphabet — avoids
// the human transcription errors those easily-confused characters cause.
const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_CODE_LENGTH = 8;

function generatePairingCode() {
  const bytes = crypto.randomBytes(PAIRING_CODE_LENGTH);
  let code = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    code += PAIRING_CODE_ALPHABET[bytes[i] % PAIRING_CODE_ALPHABET.length];
  }
  return code;
}

function hashPairingCode(code) {
  return crypto.createHash('sha256').update(String(code).toUpperCase().trim()).digest('hex');
}

module.exports = { generateDeviceCredential, hashSecret, parseDeviceToken, generatePairingCode, hashPairingCode };
