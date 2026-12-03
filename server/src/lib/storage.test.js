const { test } = require('node:test');
const assert = require('node:assert/strict');
const { save, remove, exists } = require('./storage');

test('exists() is true right after save() and false after remove() — the verification destroyCallData() relies on', async () => {
  const key = await save(Buffer.from('test audio bytes'), 'test.wav');
  assert.equal(await exists(key), true);

  await remove(key);
  assert.equal(await exists(key), false);
});

test('exists() returns false for a key that was never saved, and for a falsy key, without throwing', async () => {
  assert.equal(await exists('never-saved-key.wav'), false);
  assert.equal(await exists(null), false);
  assert.equal(await exists(undefined), false);
});
