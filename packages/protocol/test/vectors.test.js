// Golden-vector conformance (docs/protocol-v1.md §9).
//
// Two directions, both required:
//  1. produce: re-deriving the `deterministic` section from fixed seeds
//     yields byte-identical encodings (a refactor cannot silently change the
//     durable format). Proof bytes are excluded — keet-identity-key
//     attestations embed signer-local state and are not canonical.
//  2. consume: the checked-in `attested` bytes decode and verify (a
//     decoder/verifier change cannot silently reject existing history), and
//     every rejection vector still fails the way the spec says.
import test from 'brittle'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import b4a from 'b4a'
import c from 'compact-encoding'
import {
  createActor,
  decodeEvent,
  decodePayload,
  encodeUnsignedEvent,
  verifyEvent,
  encodeMemberBinding,
  verifyMemberBinding,
  ProtocolError
} from '@orchard/protocol'
import { buildDeterministic, deserializePayload } from './gen-vectors.mjs'

const FILE = fileURLToPath(new URL('./vectors/v1.json', import.meta.url))
const stored = JSON.parse(fs.readFileSync(FILE, 'utf8'))
const hex = b => b4a.toString(b, 'hex')

function storedBinding () {
  const spec = stored.deterministic.memberBinding
  return {
    workspaceId: b4a.from(stored.deterministic.workspaceId, 'hex'),
    identityKey: b4a.from(stored.deterministic.actors.B.identityKey, 'hex'),
    deviceKey: b4a.from(stored.deterministic.actors.B.deviceKey, 'hex'),
    writerKey: b4a.from(spec.writerKey, 'hex'),
    role: spec.role,
    actorKind: spec.actorKind,
    displayName: spec.displayName,
    nonce: b4a.from(spec.nonce, 'hex'),
    issuedAtMs: spec.issuedAtMs
  }
}

test('golden vectors: deterministic section rebuilds byte-identically', async t => {
  const rebuilt = await buildDeterministic()
  t.alike(JSON.parse(JSON.stringify(rebuilt)), stored.deterministic,
    'regenerated vectors differ from test/vectors/v1.json — the durable format changed; ' +
    'that requires a protocol version bump, not a vector refresh')
})

test('golden vectors: actor derivation matches pinned keys', async t => {
  for (const name of ['A', 'B']) {
    const spec = stored.deterministic.actors[name]
    const actor = await createActor({
      seed: b4a.from(spec.seed, 'hex'),
      deviceSeed: b4a.from(spec.deviceSeed, 'hex')
    })
    t.is(hex(actor.identityPublicKey), spec.identityKey, `${name} identity`)
    t.is(hex(actor.deviceKeyPair.publicKey), spec.deviceKey, `${name} device`)
  }
})

test('golden vectors: attested events decode, verify, and match the deterministic bytes', async t => {
  // the only attested event allowed to lack a deterministic twin is
  // member.add — anything else skipping the byte cross-checks is a coverage
  // hole, not a feature
  const unpinned = stored.attested.events
    .filter(e => !stored.deterministic.events.some(d => d.name === e.name))
    .map(e => e.name)
  t.alike(unpinned, ['member.add'], 'exactly member.add is attested-only')

  for (const vec of stored.attested.events) {
    const event = decodeEvent(b4a.from(vec.encodedHex, 'hex'))
    t.ok(verifyEvent(event), `${vec.name}: proof verifies`)

    const det = stored.deterministic.events.find(e => e.name === vec.name)
    if (!det) continue // member.add is attested-only (payload embeds a proof)

    t.is(event.type, det.type, `${vec.name}: type`)
    t.is(hex(event.eventId), det.eventId, `${vec.name}: eventId`)
    t.is(hex(event.writerKey), det.writerKey, `${vec.name}: writerKey`)
    t.is(event.createdAtMs, stored.deterministic.createdAtMs, `${vec.name}: createdAtMs`)
    t.is(hex(event.payload), det.payloadHex, `${vec.name}: payload bytes`)
    const { proof: _p, ...unsigned } = event
    t.is(hex(encodeUnsignedEvent(unsigned)), det.unsignedHex, `${vec.name}: unsigned envelope bytes`)
    t.alike(decodePayload(event.type, event.payload), deserializePayload(det.payload),
      `${vec.name}: decoded payload`)
  }
  // member.add: every decoded field must match the pinned binding, and the
  // proof-free payload prefix must match the pinned bytes — a codec field
  // swap cannot pass silently
  const memberAdd = stored.attested.events.find(e => e.name === 'member.add')
  const event = decodeEvent(b4a.from(memberAdd.encodedHex, 'hex'))
  const payload = decodePayload(event.type, event.payload)
  const binding = storedBinding()
  t.is(hex(payload.identityKey), hex(binding.identityKey), 'member.add: identity')
  t.is(hex(payload.deviceKey), hex(binding.deviceKey), 'member.add: device')
  t.is(hex(payload.writerKey), hex(binding.writerKey), 'member.add: writer')
  t.is(payload.role, binding.role, 'member.add: role')
  t.is(payload.actorKind, binding.actorKind, 'member.add: actorKind')
  t.is(payload.displayName, binding.displayName, 'member.add: displayName')
  t.is(hex(payload.bindingNonce), hex(binding.nonce), 'member.add: nonce')
  t.is(payload.bindingIssuedAtMs, binding.issuedAtMs, 'member.add: issuedAtMs')
  const prefixLen = event.payload.byteLength - payload.bindingProof.byteLength -
    c.encode(c.uint, payload.bindingProof.byteLength).byteLength
  t.is(hex(event.payload.subarray(0, prefixLen)), stored.deterministic.memberAddPrefixHex,
    'member.add: proof-free payload prefix bytes are pinned')
  t.ok(verifyMemberBinding({
    ...binding,
    nonce: payload.bindingNonce,
    issuedAtMs: payload.bindingIssuedAtMs
  }, payload.bindingProof), 'member.add: embedded binding proof verifies')
})

test('golden vectors: member binding bytes are pinned and proofs verify only in-domain', async t => {
  const binding = storedBinding()
  t.is(hex(encodeMemberBinding(binding)), stored.deterministic.memberBinding.bindingHex,
    'binding bytes')
  t.ok(verifyMemberBinding(binding, b4a.from(stored.attested.memberBinding.proofHex, 'hex')),
    'stored binding proof verifies')
  t.is(verifyMemberBinding(binding, b4a.from(stored.attested.memberBinding.undomainedProofHex, 'hex')),
    null, 'an undomained binding proof must not verify')
})

test('golden vectors: every rejection vector still fails as specified', async t => {
  for (const vec of stored.attested.bad) {
    let encoded
    if (vec.pad) {
      const base = b4a.from(
        stored.attested.events.find(e => e.name === vec.pad.base).encodedHex, 'hex')
      encoded = b4a.concat([base, b4a.alloc(vec.pad.length - base.byteLength)])
    } else {
      encoded = b4a.from(vec.encodedHex, 'hex')
    }
    if (vec.expect === 'decode-error') {
      t.exception(() => decodeEvent(encoded), ProtocolError, `${vec.name}: decode fails closed`)
    } else if (vec.expect === 'verify-null') {
      const event = decodeEvent(encoded) // must still decode…
      t.is(verifyEvent(event), null, `${vec.name}: verification fails`) // …but never verify
    } else {
      t.fail(`${vec.name}: unknown expectation ${vec.expect}`)
    }
  }
  // payload-level rejections: the envelope may be fine, but the typed payload
  // must fail closed
  for (const vec of stored.attested.badPayloads) {
    t.exception(() => decodePayload(vec.type, b4a.from(vec.payloadHex, 'hex')),
      ProtocolError, `${vec.name}: payload decode fails closed`)
  }
})
