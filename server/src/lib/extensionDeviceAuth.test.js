const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  generateDeviceCredential, hashSecret, parseDeviceToken,
  generatePairingCode, hashPairingCode,
} = require('./extensionDeviceAuth');

test('generateDeviceCredential produces a token whose prefix+secret round-trip through parseDeviceToken', () => {
  const { prefix, secret, rawToken, secretHash } = generateDeviceCredential();
  assert.ok(rawToken.startsWith('evfext_'));
  assert.equal(secretHash, hashSecret(secret));

  const parsed = parseDeviceToken(rawToken);
  assert.equal(parsed.prefix, prefix);
  assert.equal(parsed.secret, secret);
});

test('parseDeviceToken handles a missing label, malformed input, and falsy values without throwing', () => {
  assert.equal(parseDeviceToken(null), null);
  assert.equal(parseDeviceToken(''), null);
  assert.equal(parseDeviceToken('not-a-real-token'), null);
  assert.equal(parseDeviceToken('evfext_onlyprefix'), null);
  // The label is optional on the way in (defense in depth if something
  // strips it) — prefix.secret alone still parses.
  const bare = parseDeviceToken('abc123.def456');
  assert.deepEqual(bare, { prefix: 'abc123', secret: 'def456' });
});

test('two generated credentials never collide', () => {
  const a = generateDeviceCredential();
  const b = generateDeviceCredential();
  assert.notEqual(a.prefix, b.prefix);
  assert.notEqual(a.secretHash, b.secretHash);
});

test('generatePairingCode produces an 8-character code using only the unambiguous alphabet (no 0/O/1/I)', () => {
  for (let i = 0; i < 20; i++) {
    const code = generatePairingCode();
    assert.equal(code.length, 8);
    assert.ok(!/[01OI]/.test(code), `code ${code} must not contain an easily-confused character`);
  }
});

test('hashPairingCode is case- and whitespace-insensitive, so a human can type it either way', () => {
  const code = generatePairingCode();
  const hash1 = hashPairingCode(code);
  const hash2 = hashPairingCode(` ${code.toLowerCase()} `);
  assert.equal(hash1, hash2);
});

test('hashPairingCode produces different hashes for different codes', () => {
  assert.notEqual(hashPairingCode('ABCDEFGH'), hashPairingCode('ZZZZZZZZ'));
});
