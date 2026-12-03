// Real-DB, real-HTTP tests for the call-recording PII lifecycle: a raw
// transcript is never stored (only a redacted one, transiently), and the
// recording + transcript are both permanently deleted ("burned") the
// moment scoring completes — see jobs/callProcessing.js's runAnalysis()
// and lib/transcriptRedaction.js. Matches this app's established real-DB/
// real-HTTP convention (see leadBulkImportDistribution.test.js,
// callScoringProfile.test.js) rather than mocking Prisma or the storage
// layer for logic that genuinely touches both.
process.env.NODE_ENV = 'development';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const bcrypt = require('bcryptjs');
const { prisma } = require('../lib/db');
const { createSession } = require('../lib/auth');
const { read } = require('../lib/storage');
const { setStatusIfCurrently } = require('../jobs/callProcessing');
const app = require('../app');

const suffix = Date.now();
let agencyId, ownerId, producerId, ownerCookie, producerCookie, server, port, baseUrl;
let otherProducerId, otherProducerCookie;
let otherAgencyId, otherAgencyOwnerId, otherAgencyOwnerCookie;
const callIds = [];

const VALID_ANALYSIS = {
  summary: 'Producer discussed auto coverage, customer had budget concerns.',
  products_discussed: ['Auto'],
  objections: [{ objection: 'Price too high', handled_well: true, note: 'Offered a payment plan.' }],
  buying_signals: ['Asked about start date'],
  missed_opportunities: [],
  cross_sell_opportunities: [],
  follow_up_commitments: [],
  next_steps: ['Send written quote'],
  strengths: ['Clear explanation of coverage'],
  coaching_opportunities: ['Ask more discovery questions early'],
  overall_score: 78,
  dimension_scores: { Opening: 80, Rapport: 75, Discovery: 70, 'Needs Analysis': 72, 'Question Quality': 74, 'Product Positioning': 80, 'Value Communication': 78, 'Objection Handling': 82, Closing: 76, 'Next-Step Clarity': 79, 'Cross-Sell Awareness': 60, Professionalism: 90 },
  review_recommended: false,
};

// Only intercepts the outbound Anthropic call — everything else (our own
// test driver's fetch() calls to the local test server) passes straight
// through to the real fetch, since both share the same global.fetch.
//
// The privacy-hardened pipeline (jobs/callProcessing.js) now makes up to
// THREE separate Claude calls per call — contextual redaction, the
// independent privacy validator, and the real analysis — all through this
// same endpoint, so the mock has to tell them apart by their distinct
// system prompts rather than answering every call identically.
function mockAnalysisFetchOnce(t) {
  const realFetch = global.fetch;
  t.mock.method(global, 'fetch', async (url, ...rest) => {
    if (typeof url === 'string' && url.startsWith('https://api.anthropic.com/')) {
      const options = rest[0] || {};
      const parsedBody = options.body ? JSON.parse(options.body) : {};
      const system = parsedBody.system || '';
      const userMessage = parsedBody.messages?.[0]?.content || '';

      if (system.includes('privacy compliance auditor')) {
        return {
          ok: true,
          json: async () => ({ content: [{ type: 'text', text: JSON.stringify({ clean: true, findings: [] }) }], usage: { input_tokens: 200, output_tokens: 50 } }),
        };
      }
      if (system.includes('privacy redaction tool')) {
        // Echo the transcript back unchanged — simulates "nothing further
        // to redact" so these tests' own PII assertions (on the
        // deterministic layer) stay meaningful.
        return {
          ok: true,
          json: async () => ({ content: [{ type: 'text', text: userMessage }], usage: { input_tokens: 200, output_tokens: 100 } }),
        };
      }
      return {
        ok: true,
        json: async () => ({ content: [{ type: 'text', text: JSON.stringify(VALID_ANALYSIS) }], usage: { input_tokens: 500, output_tokens: 300 } }),
      };
    }
    return realFetch(url, ...rest);
  });
}

async function waitForStatus(callId, targetStatuses, { timeoutMs = 8000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const call = await prisma.call.findUnique({ where: { id: callId } });
    if (targetStatuses.includes(call.status)) return call;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for call ${callId} to reach [${targetStatuses.join(', ')}], stuck at ${call.status}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function wavBlob() {
  const header = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]);
  const body = Buffer.from('fake-audio-payload-for-testing-only');
  return new Blob([Buffer.concat([header, body])], { type: 'audio/wav' });
}

async function uploadCall(cookie = producerCookie) {
  const form = new FormData();
  form.append('recording', wavBlob(), 'test-call.wav');
  const res = await fetch(`${baseUrl}/api/calls`, { method: 'POST', headers: { Cookie: cookie }, body: form });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  callIds.push(body.call.id);
  return body.call;
}

before(async () => {
  const agency = await prisma.agency.create({ data: { name: `Call Burn Test Agency ${suffix}`, coachingEnabled: true } });
  agencyId = agency.id;

  const hash = await bcrypt.hash('TestPass123!', 12);
  const owner = await prisma.user.create({
    data: { email: `call-burn-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'Burn', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId, status: 'ACTIVE' },
  });
  ownerId = owner.id;
  ownerCookie = `evenflow_session=${(await createSession(ownerId)).rawToken}`;

  const producer = await prisma.user.create({
    data: { email: `call-burn-producer-${suffix}@test.local`, passwordHash: hash, firstName: 'Burn', lastName: 'Producer', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producerId = producer.id;
  producerCookie = `evenflow_session=${(await createSession(producerId)).rawToken}`;

  const otherProducer = await prisma.user.create({
    data: { email: `call-burn-other-producer-${suffix}@test.local`, passwordHash: hash, firstName: 'Other', lastName: 'Producer', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  otherProducerId = otherProducer.id;
  otherProducerCookie = `evenflow_session=${(await createSession(otherProducerId)).rawToken}`;

  const otherAgency = await prisma.agency.create({ data: { name: `Call Burn Other Agency ${suffix}`, coachingEnabled: true } });
  otherAgencyId = otherAgency.id;
  const otherAgencyOwner = await prisma.user.create({
    data: { email: `call-burn-other-agency-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'OtherAgency', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId: otherAgencyId, status: 'ACTIVE' },
  });
  otherAgencyOwnerId = otherAgencyOwner.id;
  otherAgencyOwnerCookie = `evenflow_session=${(await createSession(otherAgencyOwnerId)).rawToken}`;

  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';

  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  // Burn anything the tests themselves didn't already burn, so a failed/
  // skipped assertion never leaves a stray file behind on disk.
  const remaining = await prisma.call.findMany({ where: { id: { in: callIds } }, select: { storageKey: true } });
  const { remove } = require('../lib/storage');
  await Promise.all(remaining.map((c) => c.storageKey && remove(c.storageKey).catch(() => {})));

  await prisma.callAnalysis.deleteMany({ where: { callId: { in: callIds } } });
  await prisma.dataDestructionAudit.deleteMany({ where: { callId: { in: callIds } } });
  await prisma.call.deleteMany({ where: { id: { in: callIds } } });
  await prisma.aiUsageLog.deleteMany({ where: { agencyId } });
  await prisma.session.deleteMany({ where: { userId: { in: [ownerId, producerId, otherProducerId, otherAgencyOwnerId] } } });
  await prisma.user.deleteMany({ where: { id: { in: [ownerId, producerId, otherProducerId, otherAgencyOwnerId] } } });
  await prisma.agency.delete({ where: { id: agencyId } });
  await prisma.agency.delete({ where: { id: otherAgencyId } });
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test('uploading a recording stores a real file on disk; the API never exposes the raw storage key', async () => {
  const call = await uploadCall();
  assert.equal(call.recordingAvailable, true);
  assert.equal('storageKey' in call, false);

  const dbCall = await prisma.call.findUnique({ where: { id: call.id } });
  assert.ok(dbCall.storageKey);
  const bytes = await read(dbCall.storageKey); // throws if the file isn't really there
  assert.ok(bytes.length > 0);

  const audioRes = await fetch(`${baseUrl}/api/calls/${call.id}/audio`, { headers: { Cookie: producerCookie } });
  assert.equal(audioRes.status, 200);
});

test('manually entering a transcript with PII stores only the redacted version, never the raw one', async (t) => {
  const call = await uploadCall();
  const rawTranscript = 'Customer SSN is 123-45-6789, call back at 555-123-4567 or jane@example.com.';

  // Mocked so the PATCH's own fire-and-forget enqueueAnalysis() never makes
  // a real outbound call; waited out below so the mock stays live for its
  // entire (async) lifetime rather than being torn down mid-flight.
  mockAnalysisFetchOnce(t);

  const res = await fetch(`${baseUrl}/api/calls/${call.id}/transcript`, {
    method: 'PATCH',
    headers: { Cookie: producerCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: rawTranscript }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.ok(body.call.transcript.includes('[REDACTED-SSN]'));
  assert.ok(body.call.transcript.includes('[REDACTED-PHONE]'));
  assert.ok(body.call.transcript.includes('[REDACTED-EMAIL]'));
  assert.ok(!body.call.transcript.includes('123-45-6789'));

  const dbCall = await prisma.call.findUnique({ where: { id: call.id } });
  assert.ok(!dbCall.transcript.includes('123-45-6789'), 'the raw SSN must never be persisted, not even transiently');

  await waitForStatus(call.id, ['COMPLETE', 'FAILED']);
});

test('scoring completion burns the recording and discards the transcript — verified against the real filesystem, not just the DB flag', async (t) => {
  const call = await uploadCall();
  const dbCallBefore = await prisma.call.findUnique({ where: { id: call.id } });
  const originalStorageKey = dbCallBefore.storageKey;

  mockAnalysisFetchOnce(t);
  const patchRes = await fetch(`${baseUrl}/api/calls/${call.id}/transcript`, {
    method: 'PATCH',
    headers: { Cookie: producerCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: 'producer: hello, thanks for calling about your auto policy.' }),
  });
  assert.equal(patchRes.status, 200);

  const completed = await waitForStatus(call.id, ['COMPLETE', 'FAILED']);
  assert.equal(completed.status, 'COMPLETE', completed.failureReason || '');
  assert.equal(completed.transcript, null);
  assert.equal(completed.storageKey, null);
  assert.ok(completed.recordingDeletedAt);
  assert.ok(completed.transcriptDiscardedAt);

  // The real file is actually gone from disk, not just unlinked in the DB.
  await assert.rejects(() => read(originalStorageKey));

  const apiRes = await fetch(`${baseUrl}/api/calls/${call.id}`, { headers: { Cookie: producerCookie } });
  const apiBody = await apiRes.json();
  assert.equal(apiBody.call.recordingAvailable, false);
  assert.equal(apiBody.call.transcript, null);
  assert.ok(apiBody.call.analysis, 'the structured CallAnalysis row is the permanent record from here on');

  // Burned audio: an honest 410, never a broken/empty audio response.
  const audioRes = await fetch(`${baseUrl}/api/calls/${call.id}/audio`, { headers: { Cookie: producerCookie } });
  assert.equal(audioRes.status, 410);
  const audioBody = await audioRes.json();
  assert.equal(audioBody.error, 'RECORDING_DELETED');

  // A scored call can't have its transcript re-entered.
  const reenterRes = await fetch(`${baseUrl}/api/calls/${call.id}/transcript`, {
    method: 'PATCH',
    headers: { Cookie: producerCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: 'anything' }),
  });
  assert.equal(reenterRes.status, 409);
  const reenterBody = await reenterRes.json();
  assert.equal(reenterBody.error, 'ALREADY_SCORED');
});

test('a stale automatic-pipeline failure write can never clobber a call that a manual transcript entry already advanced past it', async () => {
  // The automatic pipeline (enqueued on upload) and a manually-entered
  // transcript (enqueued on PATCH /transcript) are two independent
  // background jobs that can race on the same call row. Deterministically
  // reproduces the exact ordering that once let the automatic pipeline's
  // "no transcription provider configured" FAILED write land after a
  // faster manual-entry path had already moved the call on to TRANSCRIBED
  // (or further) — without relying on real timing, which only reproduces
  // flakily depending on machine/CI load.
  const call = await uploadCall();
  await prisma.call.update({ where: { id: call.id }, data: { status: 'TRANSCRIBED', transcript: 'a human already entered this' } });

  const wrote = await setStatusIfCurrently(call.id, ['TRANSCRIBING'], 'FAILED', { failureReason: 'stale automatic-pipeline failure' });
  assert.equal(wrote, false, 'a FAILED write from a stale TRANSCRIBING precondition must never apply once the row has moved on');

  const afterward = await prisma.call.findUnique({ where: { id: call.id } });
  assert.equal(afterward.status, 'TRANSCRIBED', 'the manually-advanced status must survive the stale write attempt');
  assert.equal(afterward.failureReason, null, 'the stale failure reason must never be written');
});

test('a call that fails before a transcript exists keeps its recording intact for retry', async () => {
  // No transcription provider is configured in this test environment, so
  // the automatic pipeline (enqueued on upload) fails at the
  // transcription step — before any transcript exists, the recording
  // must still be there for a retry or a manual transcript entry.
  const call = await uploadCall();
  const failed = await waitForStatus(call.id, ['FAILED']);
  assert.ok(failed.failureReason);
  assert.equal(failed.transcript, null);
  assert.ok(failed.storageKey, 'recording must survive a transcription failure');

  const bytes = await read(failed.storageKey);
  assert.ok(bytes.length > 0);
});

test('a call that fails because no AI provider is configured keeps both its transcript and recording for retry', async () => {
  // With no ANTHROPIC_API_KEY, runAnalysis's independent privacy
  // validator can't run either — it fails CLOSED (see
  // jobs/callProcessing.js), so this now fails at the validation gate
  // rather than reaching analyzeTranscript at all. Either way the
  // failureReason honestly says "not configured" and nothing is lost.
  const call = await uploadCall();
  const original = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY; // forces the honest available:false path, now hit by privacy validation first
  try {
    const patchRes = await fetch(`${baseUrl}/api/calls/${call.id}/transcript`, {
      method: 'PATCH',
      headers: { Cookie: producerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript: 'producer: hi there, calling about your renewal.' }),
    });
    assert.equal(patchRes.status, 200);

    const failed = await waitForStatus(call.id, ['FAILED']);
    assert.ok(failed.failureReason.includes('not configured'));
    assert.ok(failed.transcript, 'transcript must be preserved so a retry does not require re-recording');
    assert.ok(failed.storageKey, 'recording is not burned until scoring actually succeeds');

    const bytes = await read(failed.storageKey);
    assert.ok(bytes.length > 0);
  } finally {
    if (original) process.env.ANTHROPIC_API_KEY = original;
  }
});

// A real call recording/transcript is at least as sensitive as a Lead
// record, which already gets this exact rule via leads.js's
// authorizeLeadAccess (a PRODUCER is confined to their own records, never
// just "anyone in the agency"). These confirm routes/calls.js's
// authorizeCallAccess applies the same rule, across every route that
// takes a call id.
test('a producer cannot view, hear, retry, or edit another producer\'s call in the same agency', async () => {
  const call = await uploadCall(producerCookie);
  await waitForStatus(call.id, ['FAILED']); // no transcription provider configured in this test env

  const getRes = await fetch(`${baseUrl}/api/calls/${call.id}`, { headers: { Cookie: otherProducerCookie } });
  assert.equal(getRes.status, 403);

  const audioRes = await fetch(`${baseUrl}/api/calls/${call.id}/audio`, { headers: { Cookie: otherProducerCookie } });
  assert.equal(audioRes.status, 403);

  const retryRes = await fetch(`${baseUrl}/api/calls/${call.id}/retry`, { method: 'POST', headers: { Cookie: otherProducerCookie } });
  assert.equal(retryRes.status, 403);

  const transcriptRes = await fetch(`${baseUrl}/api/calls/${call.id}/transcript`, {
    method: 'PATCH',
    headers: { Cookie: otherProducerCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: 'someone else trying to enter this producer\'s transcript' }),
  });
  assert.equal(transcriptRes.status, 403);

  const videoRes = await fetch(`${baseUrl}/api/calls/${call.id}/video`, {
    method: 'PATCH',
    headers: { Cookie: otherProducerCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ bunnyVideoId: 'not-mine' }),
  });
  assert.equal(videoRes.status, 403);
});

test('a producer can still fully view, hear, and act on their own call', async () => {
  const call = await uploadCall(producerCookie);

  const getRes = await fetch(`${baseUrl}/api/calls/${call.id}`, { headers: { Cookie: producerCookie } });
  assert.equal(getRes.status, 200);

  const audioRes = await fetch(`${baseUrl}/api/calls/${call.id}/audio`, { headers: { Cookie: producerCookie } });
  assert.equal(audioRes.status, 200);
});

test('an agency owner/manager can still view any producer\'s call within their own agency', async () => {
  const call = await uploadCall(producerCookie);

  const getRes = await fetch(`${baseUrl}/api/calls/${call.id}`, { headers: { Cookie: ownerCookie } });
  assert.equal(getRes.status, 200);
});

test('no role can reach a call belonging to a different agency', async () => {
  const call = await uploadCall(producerCookie);

  const ownerRes = await fetch(`${baseUrl}/api/calls/${call.id}`, { headers: { Cookie: otherAgencyOwnerCookie } });
  assert.equal(ownerRes.status, 403);

  const audioRes = await fetch(`${baseUrl}/api/calls/${call.id}/audio`, { headers: { Cookie: otherAgencyOwnerCookie } });
  assert.equal(audioRes.status, 403);
});
