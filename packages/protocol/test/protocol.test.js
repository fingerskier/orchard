import test from 'brittle'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import IdentityKey from 'keet-identity-key'

import {
  PROTOCOL_VERSION,
  EVENT,
  ROLE,
  ACTOR_KIND,
  LIMITS,
  createEventId,
  createBindingNonce,
  createActor,
  buildEvent,
  encodeEvent,
  encodeUnsignedEvent,
  decodeEvent,
  verifyEvent,
  encodePayload,
  decodePayload,
  encodeMemberBinding,
  attestMemberBinding,
  verifyMemberBinding,
  validateChannelId,
  fingerprint,
  ProtocolError,
  SIGNING_DOMAIN
} from '@orchard/protocol'

async function makeActor () {
  const mnemonic = IdentityKey.generateMnemonic()
  return createActor({ mnemonic })
}

function makeWorkspaceId () {
  return crypto.randomBytes(32)
}

function makeBinding (candidate, workspaceId, overrides = {}) {
  return {
    workspaceId,
    identityKey: candidate.identityPublicKey,
    deviceKey: candidate.deviceKeyPair.publicKey,
    writerKey: crypto.randomBytes(32),
    role: ROLE.WRITER,
    actorKind: ACTOR_KIND.AGENT,
    displayName: 'build-agent',
    nonce: createBindingNonce(),
    issuedAtMs: 1783699200000,
    ...overrides
  }
}

function makeMessageEvent (actor, workspaceId, overrides = {}) {
  return buildEvent({
    workspaceId,
    type: EVENT.MESSAGE_ADD,
    writerKey: overrides.writerKey ?? crypto.randomBytes(32),
    payload: {
      channelId: 'main',
      kind: 'text',
      mediaType: 'text/markdown',
      text: overrides.text ?? 'hello orchard',
      targets: overrides.targets ?? ['*'],
      replyTo: null,
      threadId: null,
      correlationId: overrides.correlationId ?? null,
      labels: overrides.labels ?? {}
    },
    actor
  })
}

test('actor creation derives identity and device keys with bootstrap proof', async t => {
  const actor = await makeActor()
  t.is(actor.identityPublicKey.byteLength, 32)
  t.is(actor.deviceKeyPair.publicKey.byteLength, 32)
  t.ok(b4a.isBuffer(actor.bootstrapProof))
  t.unlike(actor.identityPublicKey, actor.deviceKeyPair.publicKey)
})

test('event id is 16 random bytes', async t => {
  const a = createEventId()
  const b = createEventId()
  t.is(a.byteLength, 16)
  t.unlike(a, b)
})

test('encode/decode round trip is byte stable', async t => {
  const actor = await makeActor()
  const workspaceId = makeWorkspaceId()
  const event = makeMessageEvent(actor, workspaceId)
  const buf1 = encodeEvent(event)
  const decoded = decodeEvent(buf1)
  const buf2 = encodeEvent(decoded)
  t.alike(buf1, buf2)
  t.is(decoded.version, PROTOCOL_VERSION)
  t.alike(decoded.workspaceId, workspaceId)
  t.is(decoded.type, EVENT.MESSAGE_ADD)
  const payload = decodePayload(decoded.type, decoded.payload)
  t.is(payload.text, 'hello orchard')
  t.is(payload.channelId, 'main')
})

test('signed event verifies and binds identity + device', async t => {
  const actor = await makeActor()
  const event = makeMessageEvent(actor, makeWorkspaceId())
  const info = verifyEvent(event)
  t.ok(info)
  t.alike(info.identityPublicKey, actor.identityPublicKey)
  t.alike(info.devicePublicKey, actor.deviceKeyPair.publicKey)
})

test('tampered payload fails verification', async t => {
  const actor = await makeActor()
  const event = makeMessageEvent(actor, makeWorkspaceId())
  const buf = encodeEvent(event)
  // flip a byte inside the payload region (last quarter of the buffer, before proof tail is fine —
  // locate by mutating decoded copy instead)
  const evil = decodeEvent(buf)
  evil.payload = b4a.from(evil.payload)
  evil.payload[0] ^= 0xff
  t.is(verifyEvent(evil), null)
})

test('event replayed into another workspace fails verification', async t => {
  const actor = await makeActor()
  const event = makeMessageEvent(actor, makeWorkspaceId())
  const evil = decodeEvent(encodeEvent(event))
  evil.workspaceId = makeWorkspaceId()
  t.is(verifyEvent(evil), null)
})

test('claiming another identity fails verification', async t => {
  const actorA = await makeActor()
  const actorB = await makeActor()
  const event = makeMessageEvent(actorA, makeWorkspaceId())
  const evil = decodeEvent(encodeEvent(event))
  evil.authorIdentity = actorB.identityPublicKey
  t.is(verifyEvent(evil), null)
})

test('unknown event type fails closed on decode', async t => {
  const actor = await makeActor()
  const event = makeMessageEvent(actor, makeWorkspaceId())
  const buf = encodeEvent(event)
  const evil = decodeEvent(buf)
  evil.type = 250
  t.exception(() => encodeEvent(evil), /unknown event type/i)
  t.exception(() => decodePayload(250, evil.payload), /unknown event type/i)
})

test('oversized message text rejected at payload encode', async t => {
  const big = 'x'.repeat(LIMITS.MAX_TEXT_BYTES + 1)
  t.exception(() => encodePayload(EVENT.MESSAGE_ADD, {
    channelId: 'main',
    kind: 'text',
    mediaType: 'text/plain',
    text: big,
    targets: ['*'],
    replyTo: null,
    threadId: null,
    correlationId: null,
    labels: {}
  }), ProtocolError)
})

test('oversized encoded event rejected at decode', async t => {
  const junk = crypto.randomBytes(LIMITS.MAX_EVENT_BYTES + 1)
  t.exception(() => decodeEvent(junk), ProtocolError)
})

test('channel id validation', async t => {
  t.ok(validateChannelId('main'))
  t.ok(validateChannelId('dev-ops'))
  t.absent(validateChannelId('Bad Name!'))
  t.absent(validateChannelId(''))
  t.absent(validateChannelId('x'.repeat(LIMITS.MAX_CHANNEL_ID_LENGTH + 1)))
})

test('label limits enforced', async t => {
  const labels = {}
  for (let i = 0; i < LIMITS.MAX_LABELS + 1; i++) labels['k' + i] = 'v'
  const actor = await makeActor()
  t.exception(() => makeMessageEvent(actor, makeWorkspaceId(), { labels }), ProtocolError)
})

test('genesis payload round trip', async t => {
  const payload = {
    workspaceName: 'lab',
    displayName: 'Matt',
    actorKind: ACTOR_KIND.HUMAN,
    schemaVersion: 1
  }
  const buf = encodePayload(EVENT.WORKSPACE_GENESIS, payload)
  const back = decodePayload(EVENT.WORKSPACE_GENESIS, buf)
  t.alike(back, payload)
})

test('member binding attested by candidate verifies', async t => {
  const owner = await makeActor()
  const candidate = await makeActor()
  const workspaceId = makeWorkspaceId()
  const binding = makeBinding(candidate, workspaceId)
  const proof = attestMemberBinding(binding, candidate)
  const info = verifyMemberBinding(binding, proof)
  t.ok(info)
  t.alike(info.identityPublicKey, candidate.identityPublicKey)

  // owner cannot forge candidate binding
  const forged = attestMemberBinding(binding, owner)
  t.is(verifyMemberBinding(binding, forged), null)

  // binding is workspace specific
  const other = { ...binding, workspaceId: makeWorkspaceId() }
  t.is(verifyMemberBinding(other, proof), null)
})

test('member.add payload carries binding and proof round trip', async t => {
  const candidate = await makeActor()
  const workspaceId = makeWorkspaceId()
  const binding = makeBinding(candidate, workspaceId)
  const proof = attestMemberBinding(binding, candidate)
  const payload = {
    ...binding,
    bindingNonce: binding.nonce,
    bindingIssuedAtMs: binding.issuedAtMs,
    bindingProof: proof
  }
  const buf = encodePayload(EVENT.MEMBER_ADD, payload)
  const back = decodePayload(EVENT.MEMBER_ADD, buf)
  t.alike(back.identityKey, binding.identityKey)
  t.alike(back.bindingNonce, binding.nonce)
  t.is(back.bindingIssuedAtMs, binding.issuedAtMs)
  t.alike(back.bindingProof, proof)
  t.is(back.role, ROLE.WRITER)
  t.is(back.actorKind, ACTOR_KIND.AGENT)
  // every peer re-verifies candidate consent from the replicated payload alone
  t.ok(verifyMemberBinding({
    ...back,
    workspaceId,
    nonce: back.bindingNonce,
    issuedAtMs: back.bindingIssuedAtMs
  }, back.bindingProof))
})

test('fingerprint is short and stable', async t => {
  const key = crypto.randomBytes(32)
  const fp1 = fingerprint(key)
  const fp2 = fingerprint(key)
  t.is(fp1, fp2)
  t.ok(fp1.length >= 8 && fp1.length <= 16)
})

test('encodeMemberBinding is canonical', async t => {
  const candidate = await makeActor()
  const binding = makeBinding(candidate, makeWorkspaceId(), { displayName: 'a' })
  t.alike(encodeMemberBinding(binding), encodeMemberBinding({ ...binding }))
})

test('timestamp outside the valid Date range fails closed', async t => {
  const actor = await makeActor()
  const workspaceId = makeWorkspaceId()
  const payload = {
    channelId: 'main',
    kind: 'text',
    mediaType: 'text/markdown',
    text: 'when?',
    targets: ['*'],
    replyTo: null,
    threadId: null,
    correlationId: null,
    labels: {}
  }
  // MAX_TIMESTAMP_MS is the largest renderable Date; the boundary passes
  const atMax = buildEvent({
    workspaceId,
    type: EVENT.MESSAGE_ADD,
    writerKey: crypto.randomBytes(32),
    payload,
    actor,
    createdAtMs: LIMITS.MAX_TIMESTAMP_MS
  })
  t.ok(decodeEvent(encodeEvent(atMax)))
  t.ok(new Date(atMax.createdAtMs).toISOString())
  // anything beyond it is rejected before the event can escape or apply
  t.exception(() => buildEvent({
    workspaceId,
    type: EVENT.MESSAGE_ADD,
    writerKey: crypto.randomBytes(32),
    payload,
    actor,
    createdAtMs: LIMITS.MAX_TIMESTAMP_MS + 1
  }), /createdAtMs/)
  t.exception(() => buildEvent({
    workspaceId,
    type: EVENT.MESSAGE_ADD,
    writerKey: crypto.randomBytes(32),
    payload,
    actor,
    createdAtMs: Number.MAX_SAFE_INTEGER
  }), /createdAtMs/)
})

test('signature domains separate events from member bindings', async t => {
  const actor = await makeActor()
  const workspaceId = makeWorkspaceId()

  // a binding proof is bound to the member-binding domain: the identical
  // bytes do NOT verify without it
  const binding = makeBinding(actor, workspaceId)
  const bindingProof = attestMemberBinding(binding, actor)
  t.ok(verifyMemberBinding(binding, bindingProof))
  t.is(IdentityKey.verify(bindingProof, encodeMemberBinding(binding), {
    expectedIdentity: actor.identityPublicKey,
    expectedDevice: actor.deviceKeyPair.publicKey
  }), null, 'binding proof must not verify without its domain prefix')

  // an event proof is bound to the event domain likewise
  const event = makeMessageEvent(actor, workspaceId)
  const { proof, ...unsigned } = event
  t.ok(verifyEvent(event))
  t.is(IdentityKey.verify(proof, encodeUnsignedEvent(unsigned), {
    expectedIdentity: actor.identityPublicKey,
    expectedDevice: actor.deviceKeyPair.publicKey
  }), null, 'event proof must not verify without its domain prefix')

  // and the domains are distinct
  t.unlike(SIGNING_DOMAIN.EVENT, SIGNING_DOMAIN.MEMBER_BINDING)
})

test('identifier grammars are enforced (ADR 0006)', async t => {
  const actor = await makeActor()
  const workspaceId = makeWorkspaceId()
  const good = overrides => makeMessageEvent(actor, workspaceId, overrides)

  // targets: '*' or 64-char hex identity, never empty
  t.ok(good({ targets: ['*'] }))
  t.ok(good({ targets: ['ab'.repeat(32)] }))
  t.exception(() => good({ targets: [] }), /targets/i)
  t.exception(() => good({ targets: ['agent:def456'] }), /target/i)
  t.exception(() => good({ targets: ['AB'.repeat(32)] }), /target/i)

  // correlationId: bounded, control-character free
  t.ok(good({ correlationId: 'job-42' }))
  t.exception(() => good({ correlationId: 'badbell' }), /correlationId/i)
  t.exception(() => good({ correlationId: 'x'.repeat(LIMITS.MAX_ID_STRING_LENGTH + 1) }), /correlationId/i)

  // replyTo/threadId: 32-char hex event ids
  const payload = (over = {}) => ({
    channelId: 'main',
    kind: 'text',
    mediaType: 'text/markdown',
    text: 'x',
    targets: ['*'],
    replyTo: null,
    threadId: null,
    correlationId: null,
    labels: {},
    ...over
  })
  const eid = b4a.toString(createEventId(), 'hex')
  t.ok(encodePayload(EVENT.MESSAGE_ADD, payload({ replyTo: eid, threadId: eid })))
  t.exception(() => encodePayload(EVENT.MESSAGE_ADD, payload({ replyTo: 'm1' })), /replyTo/i)
  t.exception(() => encodePayload(EVENT.MESSAGE_ADD, payload({ threadId: 'not-hex' })), /threadId/i)
})

test('genesis schemaVersion is exactly 1', async t => {
  const base = { workspaceName: 'lab', displayName: 'Matt', actorKind: ACTOR_KIND.HUMAN }
  t.ok(encodePayload(EVENT.WORKSPACE_GENESIS, { ...base, schemaVersion: 1 }))
  t.exception(() => encodePayload(EVENT.WORKSPACE_GENESIS, { ...base, schemaVersion: 2 }), /schemaVersion/i)
  t.exception(() => encodePayload(EVENT.WORKSPACE_GENESIS, { ...base, schemaVersion: 0 }), /schemaVersion/i)
})

test('binding nonce and issuedAtMs are validated', async t => {
  const actor = await makeActor()
  const workspaceId = makeWorkspaceId()
  t.exception(() => encodeMemberBinding(makeBinding(actor, workspaceId, { nonce: crypto.randomBytes(8) })), /nonce/i)
  t.exception(() => encodeMemberBinding(makeBinding(actor, workspaceId, { issuedAtMs: LIMITS.MAX_TIMESTAMP_MS + 1 })), /issuedAtMs/i)
  // two requests for the same keys/role still differ by nonce -> different signed bytes
  const b1 = makeBinding(actor, workspaceId)
  const b2 = { ...b1, nonce: createBindingNonce() }
  t.unlike(encodeMemberBinding(b1), encodeMemberBinding(b2))
})

test('trailing bytes are rejected on decode (full consumption)', async t => {
  const actor = await makeActor()
  const event = makeMessageEvent(actor, makeWorkspaceId())
  const encoded = encodeEvent(event)
  t.exception(() => decodeEvent(b4a.concat([encoded, b4a.from([0x42])])), /trailing/i)
  t.exception(() => decodePayload(EVENT.MESSAGE_ADD, b4a.concat([event.payload, b4a.from([0x42])])), /trailing/i)
})
