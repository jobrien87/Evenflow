// Real-DB, real-HTTP tests for the Platform Owner Chats tab: a Platform
// Owner can read/post in any agency's AGENCY-type team room without being
// a real ConversationParticipant row, via routes/chat.js's
// platformOwnerAgencyBypass — deliberately scoped to AGENCY conversations
// only, never LEAD/TRANSFER.
process.env.NODE_ENV = 'development';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('http');
const bcrypt = require('bcryptjs');
const { prisma } = require('../lib/db');
const { createSession } = require('../lib/auth');
const app = require('../app');

const suffix = Date.now();
let agencyId, ownerId, ownerCookie, platformOwnerId, platformOwnerCookie, producerId, producerCookie, leadId, customerId, server, baseUrl;

before(async () => {
  const agency = await prisma.agency.create({ data: { name: `Chat Test Agency ${suffix}` } });
  agencyId = agency.id;
  const hash = await bcrypt.hash('TestPass123!', 12);

  const owner = await prisma.user.create({
    data: { email: `chat-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'Chat', lastName: 'Owner', role: 'AGENCY_OWNER', agencyId, status: 'ACTIVE' },
  });
  ownerId = owner.id;
  const ownerSession = await createSession(ownerId);
  ownerCookie = `evenflow_session=${ownerSession.rawToken}`;

  const platformOwner = await prisma.user.create({
    data: { email: `chat-platform-owner-${suffix}@test.local`, passwordHash: hash, firstName: 'Platform', lastName: 'Owner', role: 'PLATFORM_OWNER', status: 'ACTIVE' },
  });
  platformOwnerId = platformOwner.id;
  const platformSession = await createSession(platformOwnerId);
  platformOwnerCookie = `evenflow_session=${platformSession.rawToken}`;

  // A real, active agency member — becomes a genuine ConversationParticipant
  // of the AGENCY team room once synced (unlike the platform owner above,
  // who only ever gets in via the bypass), so there's someone real to
  // @-mention.
  const producer = await prisma.user.create({
    data: { email: `chat-producer-${suffix}@test.local`, passwordHash: hash, firstName: 'Produce', lastName: 'Markson', role: 'PRODUCER', agencyId, status: 'ACTIVE' },
  });
  producerId = producer.id;
  const producerSession = await createSession(producerId);
  producerCookie = `evenflow_session=${producerSession.rawToken}`;

  const customer = await prisma.customer.create({ data: { firstName: 'Lead', lastName: 'Customer' } });
  customerId = customer.id;
  const lead = await prisma.lead.create({
    data: { agencyId, customerId, assignedToId: ownerId, createdById: ownerId, status: 'NEW' },
  });
  leadId = lead.id;

  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  const conversations = await prisma.conversation.findMany({ where: { agencyId } });
  const conversationIds = conversations.map((c) => c.id);
  const messages = await prisma.message.findMany({ where: { conversationId: { in: conversationIds } }, select: { id: true } });
  const messageIds = messages.map((m) => m.id);
  await prisma.messageReaction.deleteMany({ where: { messageId: { in: messageIds } } });
  await prisma.messageMention.deleteMany({ where: { messageId: { in: messageIds } } });
  // Clear replyToId self-references before deleting messages — Message has
  // no onDelete: Cascade (no migration in this schema does), so a reply
  // still pointing at a to-be-deleted original would violate the FK.
  await prisma.message.updateMany({ where: { conversationId: { in: conversationIds } }, data: { replyToId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: conversationIds } } });
  await prisma.conversationParticipant.deleteMany({ where: { conversationId: { in: conversationIds } } });
  await prisma.conversation.deleteMany({ where: { agencyId } });
  await prisma.lead.deleteMany({ where: { id: leadId } });
  await prisma.customer.deleteMany({ where: { id: customerId } });
  await prisma.notification.deleteMany({ where: { userId: { in: [ownerId, platformOwnerId, producerId] } } });
  await prisma.session.deleteMany({ where: { userId: { in: [ownerId, platformOwnerId, producerId] } } });
  await prisma.user.deleteMany({ where: { id: { in: [ownerId, platformOwnerId, producerId] } } });
  await prisma.agency.delete({ where: { id: agencyId } });
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test('a Platform Owner can open, read, and post in an agency\'s AGENCY team room without ever being a participant row', async () => {
  const entityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/AGENCY/${agencyId}`, { headers: { Cookie: platformOwnerCookie } });
  assert.equal(entityRes.status, 200);
  const { conversation } = await entityRes.json();
  assert.equal(conversation.relatedEntityType, 'AGENCY');

  const participant = await prisma.conversationParticipant.findUnique({
    where: { conversationId_userId: { conversationId: conversation.id, userId: platformOwnerId } },
  });
  assert.equal(participant, null, 'the platform owner must never need a real participant row to get access');

  const getRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: platformOwnerCookie } });
  assert.equal(getRes.status, 200, 'reading messages must succeed despite no participant row');

  const postRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ content: 'Checking in from the platform team.' }),
  });
  assert.equal(postRes.status, 201, 'posting must succeed despite no participant row');
  const { message } = await postRes.json();
  assert.equal(message.authorId, platformOwnerId);

  // The real agency owner (a genuine participant) must see the platform
  // owner's message when they read the same room.
  const ownerGetRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: ownerCookie } });
  assert.equal(ownerGetRes.status, 200);
  const { messages } = await ownerGetRes.json();
  assert.ok(messages.some((m) => m.id === message.id), 'the agency owner must see the platform owner\'s message in their own team room');
});

test('the platform-owner bypass is scoped to AGENCY conversations only — a LEAD thread the platform owner is not a participant of still 403s', async () => {
  const entityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/LEAD/${leadId}`, { headers: { Cookie: ownerCookie } });
  assert.equal(entityRes.status, 200);
  const { conversation } = await entityRes.json();
  assert.equal(conversation.relatedEntityType, 'LEAD');

  const getRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: platformOwnerCookie } });
  assert.equal(getRes.status, 403, 'a platform owner with no real stake in this specific lead thread must not get a free pass the way AGENCY rooms do');

  const postRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ content: 'Should not be allowed.' }),
  });
  assert.equal(postRes.status, 403);
});

test('reacting to a message toggles a MessageReaction row, visible on the next read and reversible by reacting the same emoji again', async () => {
  const entityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/AGENCY/${agencyId}`, { headers: { Cookie: ownerCookie } });
  const { conversation } = await entityRes.json();

  const postRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: 'React to this.' }),
  });
  const { message } = await postRes.json();

  const reactRes = await fetch(`${baseUrl}/api/chat/messages/${message.id}/reactions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ emoji: '👍' }),
  });
  assert.equal(reactRes.status, 200);
  const reactBody = await reactRes.json();
  assert.equal(reactBody.reacted, true);

  const getRes1 = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: ownerCookie } });
  const { messages: messages1 } = await getRes1.json();
  const found1 = messages1.find((m) => m.id === message.id);
  assert.ok(found1.reactions.some((r) => r.userId === ownerId && r.emoji === '👍'), 'the reaction must show up on the next read');

  const unreactRes = await fetch(`${baseUrl}/api/chat/messages/${message.id}/reactions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ emoji: '👍' }),
  });
  assert.equal(unreactRes.status, 200);
  const unreactBody = await unreactRes.json();
  assert.equal(unreactBody.reacted, false, 'reacting with the same emoji again must toggle it off');

  const getRes2 = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: ownerCookie } });
  const { messages: messages2 } = await getRes2.json();
  const found2 = messages2.find((m) => m.id === message.id);
  assert.equal(found2.reactions.length, 0, 'un-reacting must remove the row');
});

test('an unknown emoji is rejected, and the reaction route honors the same access rules as reading/posting in the conversation', async () => {
  const agencyEntityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/AGENCY/${agencyId}`, { headers: { Cookie: ownerCookie } });
  const { conversation: agencyConversation } = await agencyEntityRes.json();
  const agencyPostRes = await fetch(`${baseUrl}/api/chat/conversations/${agencyConversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: 'For the bypass reaction test.' }),
  });
  const { message: agencyMessage } = await agencyPostRes.json();

  const badEmojiRes = await fetch(`${baseUrl}/api/chat/messages/${agencyMessage.id}/reactions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ emoji: '🚀' }),
  });
  assert.equal(badEmojiRes.status, 400, 'only the fixed quick-react palette is accepted');

  // The platform owner's AGENCY-room bypass (platformOwnerAgencyBypass)
  // must also cover reacting, not just reading/posting.
  const bypassReactRes = await fetch(`${baseUrl}/api/chat/messages/${agencyMessage.id}/reactions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ emoji: '❤️' }),
  });
  assert.equal(bypassReactRes.status, 200, 'the platform owner must be able to react in an agency team room without a participant row');

  // Same platform owner, same emoji route, but against a LEAD thread they
  // are not a participant of — the bypass must stay scoped to AGENCY only.
  const leadEntityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/LEAD/${leadId}`, { headers: { Cookie: ownerCookie } });
  const { conversation: leadConversation } = await leadEntityRes.json();
  const leadPostRes = await fetch(`${baseUrl}/api/chat/conversations/${leadConversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: 'For the forbidden reaction test.' }),
  });
  const { message: leadMessage } = await leadPostRes.json();

  const forbiddenReactRes = await fetch(`${baseUrl}/api/chat/messages/${leadMessage.id}/reactions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: platformOwnerCookie },
    body: JSON.stringify({ emoji: '😂' }),
  });
  assert.equal(forbiddenReactRes.status, 403, 'a platform owner with no real stake in this lead thread must not be able to react either');
});

test('replyToId only links within the same conversation — a reply in the right conversation carries its quoted message, a cross-conversation id is silently dropped', async () => {
  const agencyEntityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/AGENCY/${agencyId}`, { headers: { Cookie: ownerCookie } });
  const { conversation: agencyConversation } = await agencyEntityRes.json();
  const leadEntityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/LEAD/${leadId}`, { headers: { Cookie: ownerCookie } });
  const { conversation: leadConversation } = await leadEntityRes.json();

  const originalRes = await fetch(`${baseUrl}/api/chat/conversations/${agencyConversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: 'The original message.' }),
  });
  const { message: original } = await originalRes.json();

  // Same-conversation reply: replyToId must stick and the GET's include
  // must resolve the quoted message.
  const replyRes = await fetch(`${baseUrl}/api/chat/conversations/${agencyConversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: 'A real reply.', replyToId: original.id }),
  });
  assert.equal(replyRes.status, 201);
  const { message: reply } = await replyRes.json();
  assert.equal(reply.replyToId, original.id);

  const getRes = await fetch(`${baseUrl}/api/chat/conversations/${agencyConversation.id}/messages`, { headers: { Cookie: ownerCookie } });
  const { messages } = await getRes.json();
  const foundReply = messages.find((m) => m.id === reply.id);
  assert.equal(foundReply.replyTo?.id, original.id);
  assert.equal(foundReply.replyTo?.content, 'The original message.');

  // Cross-conversation reply: a replyToId pointing at a message in a
  // DIFFERENT conversation must be dropped, not trusted from the client.
  const crossReplyRes = await fetch(`${baseUrl}/api/chat/conversations/${leadConversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: 'Pretending to reply across conversations.', replyToId: original.id }),
  });
  assert.equal(crossReplyRes.status, 201);
  const { message: crossReply } = await crossReplyRes.json();
  assert.equal(crossReply.replyToId, null, 'a replyToId from another conversation must never be trusted');
});

test('GET participants returns every real participant of the conversation except the caller themselves', async () => {
  const entityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/AGENCY/${agencyId}`, { headers: { Cookie: ownerCookie } });
  const { conversation } = await entityRes.json();

  const asOwnerRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/participants`, { headers: { Cookie: ownerCookie } });
  assert.equal(asOwnerRes.status, 200);
  const { participants: asOwner } = await asOwnerRes.json();
  assert.ok(asOwner.some((p) => p.id === producerId), 'a real agency member must be a mentionable participant');
  assert.ok(!asOwner.some((p) => p.id === ownerId), 'the caller must never see themselves in their own candidate list');
  assert.ok(asOwner.some((p) => p.id === platformOwnerId), 'the platform owner bypasses this room without a real participant row, but must still be listed as a mentionable candidate');

  const asProducerRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/participants`, { headers: { Cookie: producerCookie } });
  assert.equal(asProducerRes.status, 200);
  const { participants: asProducer } = await asProducerRes.json();
  assert.ok(asProducer.some((p) => p.id === ownerId));
  assert.ok(!asProducer.some((p) => p.id === producerId));
});

test('mentioning a real participant records a MessageMention and fires a chat.mention notification instead of chat.message; a non-participant id is silently dropped', async () => {
  const entityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/AGENCY/${agencyId}`, { headers: { Cookie: ownerCookie } });
  const { conversation } = await entityRes.json();

  const postRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: '@Produce Markson can you take a look at this?', mentionedUserIds: [producerId] }),
  });
  assert.equal(postRes.status, 201);
  const { message } = await postRes.json();

  const getRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: ownerCookie } });
  const { messages } = await getRes.json();
  const found = messages.find((m) => m.id === message.id);
  assert.equal(found.mentions.length, 1);
  assert.equal(found.mentions[0].userId, producerId);

  const notification = await prisma.notification.findFirst({
    where: { userId: producerId, type: 'chat.mention' },
    orderBy: { createdAt: 'desc' },
  });
  assert.ok(notification, 'a mentioned real participant must get a chat.mention notification');
  assert.match(notification.title, /mentioned you/);
  assert.equal(notification.relatedEntityType, conversation.relatedEntityType);
  assert.equal(notification.relatedEntityId, conversation.relatedEntityId);

  // A fake/non-participant id (and the author's own id) must never be
  // trusted blindly — silently dropped, not stored and not notified.
  const fakeId = crypto.randomUUID();
  const droppedRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: 'Mentioning a stranger and myself.', mentionedUserIds: [fakeId, ownerId] }),
  });
  assert.equal(droppedRes.status, 201);
  const { message: droppedMessage } = await droppedRes.json();
  const getRes2 = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: ownerCookie } });
  const { messages: messages2 } = await getRes2.json();
  const foundDropped = messages2.find((m) => m.id === droppedMessage.id);
  assert.equal(foundDropped.mentions.length, 0, 'a fake id and the author\'s own id must both be dropped, never stored as a mention');
});

test('"@team" in a LEAD thread notifies every active agency member and makes them real participants, not just whoever was already in the thread', async () => {
  const entityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/LEAD/${leadId}`, { headers: { Cookie: ownerCookie } });
  const { conversation } = await entityRes.json();

  // The producer is a real, active agency member but was never added to
  // this LEAD thread (its participants are only the lead's assignedToId/
  // createdById/opener, per routes/chat.js — all ownerId here).
  const beforeRow = await prisma.conversationParticipant.findUnique({
    where: { conversationId_userId: { conversationId: conversation.id, userId: producerId } },
  });
  assert.equal(beforeRow, null, 'the producer must not already be a participant of this lead thread');

  const postRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: 'Heads up @team, need eyes on this one.' }),
  });
  assert.equal(postRes.status, 201);
  const { message } = await postRes.json();

  const getRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: ownerCookie } });
  const { messages } = await getRes.json();
  const found = messages.find((m) => m.id === message.id);
  assert.ok(found.mentions.some((m) => m.userId === producerId), 'every active agency member must be recorded as mentioned, not just real participants of this thread');

  const afterRow = await prisma.conversationParticipant.findUnique({
    where: { conversationId_userId: { conversationId: conversation.id, userId: producerId } },
  });
  assert.ok(afterRow, 'the producer must become a real participant so the notification actually leads somewhere they can read');

  const notification = await prisma.notification.findFirst({
    where: { userId: producerId, type: 'chat.mention', relatedEntityId: conversation.relatedEntityId },
    orderBy: { createdAt: 'desc' },
  });
  assert.ok(notification, 'every active agency member must get a chat.mention notification from "@team"');
  assert.match(notification.title, /mentioned @team/);
});

test('"@team" never sweeps in a deactivated agency member — only the active roster', async () => {
  const deactivated = await prisma.user.create({
    data: { email: `chat-deactivated-${suffix}@test.local`, passwordHash: 'x', firstName: 'Former', lastName: 'Rep', role: 'PRODUCER', agencyId, status: 'DEACTIVATED' },
  });

  const entityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/LEAD/${leadId}`, { headers: { Cookie: ownerCookie } });
  const { conversation } = await entityRes.json();

  const postRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: '@team another real team mention.' }),
  });
  assert.equal(postRes.status, 201);
  const { message } = await postRes.json();

  const getRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: ownerCookie } });
  const { messages } = await getRes.json();
  const found = messages.find((m) => m.id === message.id);
  assert.ok(!found.mentions.some((m) => m.userId === deactivated.id), '@team means "everyone active," not everyone who ever existed');

  await prisma.user.delete({ where: { id: deactivated.id } });
});

test('"@teammate" and "@teams" are never mistaken for "@team" — no mass notification on a plain word that happens to start with it', async () => {
  const entityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/AGENCY/${agencyId}`, { headers: { Cookie: ownerCookie } });
  const { conversation } = await entityRes.json();

  const postRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: 'Ask your @teammate, or check the @teams channel — not a real team mention either way.' }),
  });
  assert.equal(postRes.status, 201);
  const { message } = await postRes.json();

  const getRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: ownerCookie } });
  const { messages } = await getRes.json();
  const found = messages.find((m) => m.id === message.id);
  assert.equal(found.mentions.length, 0, 'neither "@teammate" nor "@teams" is a real "@team" mention');
});

// Regression test for a real production bug: GET .../messages ordered
// ascending with take: 200 returns the OLDEST 200 messages, not the most
// recent — so once a long-running room (the one persistent agency team
// chat room, in particular) ever crosses 200 total messages, every new
// message sent after that point would never appear to anyone, ever
// (reported as "it sends, nobody can see it, and it disappears right
// away" — the sender's own next poll re-fetches this same stale, capped
// window and silently wipes out their own optimistic local echo).
test('a conversation with more than 200 messages still surfaces a brand-new one — the 200 cap must keep the newest messages, never the oldest', async () => {
  const entityRes = await fetch(`${baseUrl}/api/chat/conversations/entity/AGENCY/${agencyId}`, { headers: { Cookie: ownerCookie } });
  const { conversation } = await entityRes.json();

  const base = new Date('2026-01-01T00:00:00Z').getTime();
  await prisma.message.createMany({
    data: Array.from({ length: 205 }, (_, i) => ({
      conversationId: conversation.id,
      authorId: ownerId,
      content: `backfilled message ${i}`,
      createdAt: new Date(base + i * 1000),
    })),
  });

  const postRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ content: 'This is the real new message — it must still show up.' }),
  });
  assert.equal(postRes.status, 201);
  const { message: newMessage } = await postRes.json();

  const getRes = await fetch(`${baseUrl}/api/chat/conversations/${conversation.id}/messages`, { headers: { Cookie: ownerCookie } });
  assert.equal(getRes.status, 200);
  const { messages } = await getRes.json();
  assert.equal(messages.length, 200, 'the cap itself is still exactly 200');
  assert.ok(messages.some((m) => m.id === newMessage.id), 'the brand-new message must be present — it must never be silently excluded by the 200 cap');
  assert.equal(messages[messages.length - 1].id, newMessage.id, 'the newest message must be last, preserving chronological (oldest-first) order for the client');
  assert.ok(!messages.some((m) => m.content === 'backfilled message 0'), 'the very oldest backfilled messages are the ones correctly trimmed, not the newest');
});
