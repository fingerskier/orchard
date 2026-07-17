// Golden-vector builder for protocol v1 (docs/protocol-v1.md §9).
//
// Vectors are split in two:
//
//  - `deterministic`: byte-exact encodings derived from fixed seeds/ids.
//    vectors.test.js re-derives these on every run and byte-compares them —
//    any drift in the durable format fails CI.
//  - `attested`: full signed events captured once at generation time.
//    keet-identity-key attestations embed signer-local state (a timestamp),
//    so proof BYTES are not canonical — but they must verify forever. The
//    test decodes + verifies these, and cross-checks their unsigned bytes
//    against the deterministic section.
//
// Regenerate ONLY on a deliberate protocol version bump:
//   node test/gen-vectors.mjs --write
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import b4a from 'b4a'
import IdentityKey from 'keet-identity-key'
import c from 'compact-encoding'
import {
  EVENT,
  ROLE,
  ACTOR_KIND,
  LIMITS,
  createActor,
  buildEvent,
  encodeEvent,
  encodeUnsignedEvent,
  encodePayload,
  encodeMemberBinding,
  attestMemberBinding
} from '@orchard/protocol'

const hex = b => b4a.toString(b, 'hex')
const fill = (n, v) => b4a.alloc(n, v)

const T0 = 1783699200000 // 2026-07-10T00:00:00Z, the PLAN example timestamp

async function actors () {
  const actorA = await createActor({ seed: fill(32, 0x11), deviceSeed: fill(32, 0x12) })
  const actorB = await createActor({ seed: fill(32, 0x21), deviceSeed: fill(32, 0x22) })
  return { A: actorA, B: actorB }
}

function fixtures ({ A, B }) {
  // the workspace id IS the bootstrap core key, so genesis uses it as writerKey
  const workspaceId = fill(32, 0x33)
  const writerA = workspaceId
  const writerB = fill(32, 0x44)

  const binding = {
    workspaceId,
    identityKey: B.identityPublicKey,
    deviceKey: B.deviceKeyPair.publicKey,
    writerKey: writerB,
    role: ROLE.WRITER,
    actorKind: ACTOR_KIND.AGENT,
    displayName: 'build-agent',
    nonce: fill(16, 0x61),
    issuedAtMs: T0
  }

  const defs = [
    {
      name: 'workspace.genesis',
      type: EVENT.WORKSPACE_GENESIS,
      actor: 'A',
      writerKey: writerA,
      eventId: fill(16, 0x51),
      payload: {
        schemaVersion: 1,
        workspaceName: 'orchard-lab',
        displayName: 'Matt',
        actorKind: ACTOR_KIND.HUMAN
      }
    },
    {
      name: 'channel.create',
      type: EVENT.CHANNEL_CREATE,
      actor: 'A',
      writerKey: writerA,
      eventId: fill(16, 0x52),
      payload: { channelId: 'dev', name: 'dev chatter' }
    },
    {
      name: 'member.remove',
      type: EVENT.MEMBER_REMOVE,
      actor: 'A',
      writerKey: writerA,
      eventId: fill(16, 0x55),
      payload: { identityKey: binding.identityKey, reason: 'decommissioned' }
    },
    {
      name: 'message.add',
      type: EVENT.MESSAGE_ADD,
      actor: 'B',
      writerKey: writerB,
      eventId: fill(16, 0x54),
      payload: {
        channelId: 'dev',
        kind: 'text',
        mediaType: 'text/markdown',
        text: 'Check the controller fault log.',
        targets: ['*', hex(A.identityPublicKey)],
        replyTo: hex(fill(16, 0x52)),
        threadId: hex(fill(16, 0x51)),
        correlationId: 'job-42',
        // deliberately given out of order: canonical form sorts by key
        labels: { priority: 'normal', kind: 'diagnostic' }
      }
    },
    {
      // exercises the other half of the message grammar: system kind, null
      // optional ids ('' on the wire), empty labels, single identity target
      name: 'message.add-system',
      type: EVENT.MESSAGE_ADD,
      actor: 'A',
      writerKey: writerA,
      eventId: fill(16, 0x57),
      payload: {
        channelId: 'main',
        kind: 'system',
        mediaType: 'text/plain',
        text: 'workspace policy updated',
        targets: [hex(B.identityPublicKey)],
        replyTo: null,
        threadId: null,
        correlationId: null,
        labels: {}
      }
    }
    // member.add is attested-only: its payload embeds a bindingProof, which
    // is not byte-deterministic (see header) — but its proof-free payload
    // prefix IS pinned in the deterministic section
  ]

  return { workspaceId, writerA, writerB, binding, defs }
}

// deterministic section: everything here must re-derive byte-identically
export async function buildDeterministic () {
  const acts = await actors()
  const { workspaceId, binding, defs } = fixtures(acts)

  // member.add cannot be pinned whole (its payload embeds a non-canonical
  // proof), but everything BEFORE the proof is deterministic — pin it, so a
  // codec field swap in memberAddPayload cannot pass silently
  const dummyProof = fill(4, 0x01)
  const maPayload = encodePayload(EVENT.MEMBER_ADD, {
    identityKey: binding.identityKey,
    deviceKey: binding.deviceKey,
    writerKey: binding.writerKey,
    role: binding.role,
    actorKind: binding.actorKind,
    displayName: binding.displayName,
    bindingNonce: binding.nonce,
    bindingIssuedAtMs: binding.issuedAtMs,
    bindingProof: dummyProof
  })
  const memberAddPrefix = maPayload.subarray(0,
    maPayload.byteLength - dummyProof.byteLength -
    c.encode(c.uint, dummyProof.byteLength).byteLength)

  const events = defs.map(d => {
    const unsigned = {
      version: 1,
      workspaceId,
      eventId: d.eventId,
      type: d.type,
      authorIdentity: acts[d.actor].identityPublicKey,
      authorDevice: acts[d.actor].deviceKeyPair.publicKey,
      writerKey: d.writerKey,
      createdAtMs: T0,
      payload: null // filled from buildEvent below
    }
    const built = buildEvent({
      workspaceId,
      type: d.type,
      writerKey: d.writerKey,
      payload: d.payload,
      actor: acts[d.actor],
      createdAtMs: T0,
      eventId: d.eventId
    })
    unsigned.payload = built.payload
    return {
      name: d.name,
      type: d.type,
      actor: d.actor,
      writerKey: hex(d.writerKey),
      eventId: hex(d.eventId),
      payload: serializePayload(d.payload),
      payloadHex: hex(built.payload),
      unsignedHex: hex(encodeUnsignedEvent(unsigned))
    }
  })

  return {
    protocolVersion: 1,
    createdAtMs: T0,
    workspaceId: hex(workspaceId),
    actors: {
      A: {
        seed: hex(fill(32, 0x11)),
        deviceSeed: hex(fill(32, 0x12)),
        identityKey: hex(acts.A.identityPublicKey),
        deviceKey: hex(acts.A.deviceKeyPair.publicKey)
      },
      B: {
        seed: hex(fill(32, 0x21)),
        deviceSeed: hex(fill(32, 0x22)),
        identityKey: hex(acts.B.identityPublicKey),
        deviceKey: hex(acts.B.deviceKeyPair.publicKey)
      }
    },
    memberBinding: {
      role: binding.role,
      actorKind: binding.actorKind,
      displayName: binding.displayName,
      nonce: hex(binding.nonce),
      issuedAtMs: binding.issuedAtMs,
      writerKey: hex(binding.writerKey),
      bindingHex: hex(encodeMemberBinding(binding))
    },
    memberAddPrefixHex: hex(memberAddPrefix),
    events
  }
}

// attested section: captured once, consume-only thereafter
export async function buildAttested () {
  const acts = await actors()
  const { workspaceId, writerB, binding, defs } = fixtures(acts)

  const bindingProof = attestMemberBinding(binding, acts.B)
  const undomainedBindingProof = IdentityKey.attestData(
    encodeMemberBinding(binding), acts.B.deviceKeyPair, acts.B.bootstrapProof)

  const events = defs.map(d => {
    const event = buildEvent({
      workspaceId,
      type: d.type,
      writerKey: d.writerKey,
      payload: d.payload,
      actor: acts[d.actor],
      createdAtMs: T0,
      eventId: d.eventId
    })
    return { def: d, event, encoded: encodeEvent(event) }
  })

  const memberAdd = buildEvent({
    workspaceId,
    type: EVENT.MEMBER_ADD,
    writerKey: workspaceId,
    payload: {
      identityKey: binding.identityKey,
      deviceKey: binding.deviceKey,
      writerKey: binding.writerKey,
      role: binding.role,
      actorKind: binding.actorKind,
      displayName: binding.displayName,
      bindingNonce: binding.nonce,
      bindingIssuedAtMs: binding.issuedAtMs,
      bindingProof
    },
    actor: acts.A,
    createdAtMs: T0,
    eventId: fill(16, 0x53)
  })
  events.push({
    def: { name: 'member.add', type: EVENT.MEMBER_ADD, actor: 'A' },
    event: memberAdd,
    encoded: encodeEvent(memberAdd)
  })

  // --- rejection vectors, all derived from the good ones -------------------
  const message = events.find(e => e.def.name === 'message.add')

  const mutate = (buf, fn) => {
    const copy = b4a.from(buf)
    fn(copy)
    return copy
  }

  // an event proof made WITHOUT the domain prefix (pre-freeze style)
  const { proof: _drop, ...unsignedMsg } = message.event
  const undomainedProof = IdentityKey.attestData(
    encodeUnsignedEvent(unsignedMsg), acts.B.deviceKeyPair, acts.B.bootstrapProof)
  const undomained = encodeEvent({ ...unsignedMsg, proof: undomainedProof })

  // over-range createdAtMs: patch the uint64LE timestamp in a MAX-stamped event
  const atMax = buildEvent({
    workspaceId,
    type: EVENT.MESSAGE_ADD,
    writerKey: writerB,
    payload: message.def.payload,
    actor: acts.B,
    createdAtMs: LIMITS.MAX_TIMESTAMP_MS,
    eventId: fill(16, 0x56)
  })
  const atMaxBytes = encodeEvent(atMax)
  const maxLE = b4a.alloc(8)
  new DataView(maxLE.buffer, maxLE.byteOffset).setBigUint64(0, BigInt(LIMITS.MAX_TIMESTAMP_MS), true)
  const tsOffset = b4a.toString(atMaxBytes, 'hex').indexOf(hex(maxLE)) / 2
  if (tsOffset <= 0 || !Number.isInteger(tsOffset)) throw new Error('timestamp offset not found')
  const overRange = mutate(atMaxBytes, buf => {
    new DataView(buf.buffer, buf.byteOffset).setBigUint64(tsOffset, BigInt(LIMITS.MAX_TIMESTAMP_MS) + 1n, true)
  })

  const bad = [
    {
      name: 'tampered-payload',
      expect: 'verify-null',
      encoded: mutate(message.encoded, buf => { buf[buf.byteLength - 1 - message.event.proof.byteLength - 5] ^= 0xff })
    },
    {
      name: 'wrong-version',
      expect: 'decode-error',
      encoded: mutate(message.encoded, buf => { buf[0] = 2 })
    },
    {
      name: 'unknown-tag',
      expect: 'decode-error',
      encoded: mutate(message.encoded, buf => { buf[1 + 32 + 16] = 10 })
    },
    {
      // a VALID event zero-padded past the limit, so the size bound is the
      // only rejection reason a spec-conforming decoder needs
      name: 'oversized-event',
      expect: 'decode-error',
      pad: { base: 'message.add', length: LIMITS.MAX_EVENT_BYTES + 1 }
    },
    {
      name: 'trailing-garbage',
      expect: 'decode-error',
      encoded: b4a.concat([message.encoded, b4a.from([0x42])])
    },
    // retired/reserved tags must each fail decode, not just an arbitrary
    // unassigned one (type byte sits at offset 1+32+16)
    ...[6, 7, 8, 9].map(tag => ({
      name: `reserved-tag-${tag}`,
      expect: 'decode-error',
      encoded: mutate(message.encoded, buf => { buf[1 + 32 + 16] = tag })
    })),
    {
      name: 'undomained-event-proof',
      expect: 'verify-null',
      encoded: undomained
    },
    {
      name: 'cross-workspace-replay',
      expect: 'verify-null',
      encoded: mutate(message.encoded, buf => { buf.fill(0x77, 1, 33) })
    },
    {
      name: 'identity-substitution',
      expect: 'verify-null',
      encoded: mutate(message.encoded, buf => {
        // authorIdentity sits after version(1) + workspaceId(32) + eventId(16) + type(1)
        buf.set(acts.A.identityPublicKey, 50)
      })
    },
    {
      name: 'over-range-timestamp',
      expect: 'decode-error',
      encoded: overRange
    },
    {
      name: 'zero-length-proof',
      expect: 'decode-error',
      // unsigned envelope followed by a zero-length proof buffer
      encoded: b4a.concat([encodeUnsignedEvent(unsignedMsg), b4a.from([0])])
    }
  ]

  // --- payload-level rejection vectors (decodeEvent passes; decodePayload
  // must fail closed) -------------------------------------------------------
  const msgPayload = over => ({
    channelId: 'main',
    kind: 'text',
    mediaType: 'text/plain',
    text: 'x',
    targets: ['*'],
    replyTo: null,
    threadId: null,
    correlationId: null,
    labels: {},
    ...over
  })
  const encodedNoLabels = encodePayload(EVENT.MESSAGE_ADD, msgPayload())
  const encodedLabelA = encodePayload(EVENT.MESSAGE_ADD, msgPayload({ labels: { a: '1' } }))
  const encodedLabelB = encodePayload(EVENT.MESSAGE_ADD, msgPayload({ labels: { b: '2' } }))
  const stem = encodedNoLabels.subarray(0, encodedNoLabels.byteLength - 1) // strip the 0 label count
  const pairA = encodedLabelA.subarray(stem.byteLength + 1)
  const pairB = encodedLabelB.subarray(stem.byteLength + 1)

  const validMemberAdd = encodePayload(EVENT.MEMBER_ADD, {
    identityKey: binding.identityKey,
    deviceKey: binding.deviceKey,
    writerKey: binding.writerKey,
    role: binding.role,
    actorKind: binding.actorKind,
    displayName: binding.displayName,
    bindingNonce: binding.nonce,
    bindingIssuedAtMs: binding.issuedAtMs,
    bindingProof
  })
  // role is a 1-byte uint at offset 96 (after the three fixed32 keys)
  if (validMemberAdd[96] !== ROLE.WRITER) throw new Error('member.add role offset drifted')

  const badPayloads = [
    {
      name: 'duplicate-label-keys',
      type: EVENT.MESSAGE_ADD,
      payload: b4a.concat([stem, b4a.from([2]), pairA, pairA])
    },
    {
      name: 'unsorted-label-keys',
      type: EVENT.MESSAGE_ADD,
      payload: b4a.concat([stem, b4a.from([2]), pairB, pairA])
    },
    {
      name: 'too-many-label-pairs',
      type: EVENT.MESSAGE_ADD,
      payload: b4a.concat([stem, b4a.from([20]), ...Array(20).fill(pairA)])
    },
    {
      name: 'owner-role-member-add',
      type: EVENT.MEMBER_ADD,
      payload: mutate(validMemberAdd, buf => { buf[96] = ROLE.OWNER })
    },
    {
      name: 'empty-binding-proof-member-add',
      type: EVENT.MEMBER_ADD,
      // rewrite the trailing proof (varint length prefix + bytes) as a
      // zero-length buffer
      payload: b4a.concat([
        validMemberAdd.subarray(0,
          validMemberAdd.byteLength - bindingProof.byteLength -
          c.encode(c.uint, bindingProof.byteLength).byteLength),
        b4a.from([0])
      ])
    }
  ]

  // the frozen grammar checks (ADR 0006), pinned from raw hostile bytes so a
  // loosened decode-side validator fails these vectors even if the shared
  // encode-side validator still trips in unit tests
  const enc = (codec, v) => b4a.from(c.encode(codec, v))
  const rawMsg = ({
    channelId = 'main', kind = 1, mediaType = 'text/plain', text = 'x',
    targets = ['*'], replyTo = '', threadId = '', correlationId = '', labels = []
  } = {}) => b4a.concat([
    enc(c.string, channelId),
    enc(c.uint, kind),
    enc(c.string, mediaType),
    enc(c.string, text),
    enc(c.uint, targets.length), ...targets.map(t => enc(c.string, t)),
    enc(c.string, replyTo),
    enc(c.string, threadId),
    enc(c.string, correlationId),
    enc(c.uint, labels.length), ...labels.flatMap(([k, v]) => [enc(c.string, k), enc(c.string, v)])
  ])

  const validGenesis = encodePayload(EVENT.WORKSPACE_GENESIS, {
    schemaVersion: 1, workspaceName: 'lab', displayName: 'Matt', actorKind: ACTOR_KIND.HUMAN
  })

  badPayloads.push(
    { name: 'invalid-target-form', type: EVENT.MESSAGE_ADD, payload: rawMsg({ targets: ['agent:def456'] }) },
    { name: 'empty-targets', type: EVENT.MESSAGE_ADD, payload: rawMsg({ targets: [] }) },
    { name: 'too-many-targets', type: EVENT.MESSAGE_ADD, payload: rawMsg({ targets: Array(LIMITS.MAX_TARGETS + 1).fill('*') }) },
    { name: 'bad-reply-to', type: EVENT.MESSAGE_ADD, payload: rawMsg({ replyTo: 'm1' }) },
    { name: 'control-char-correlation-id', type: EVENT.MESSAGE_ADD, payload: rawMsg({ correlationId: 'bad' + String.fromCharCode(7) + 'bell' }) },
    { name: 'bad-channel-id', type: EVENT.MESSAGE_ADD, payload: rawMsg({ channelId: 'Bad Name!' }) },
    { name: 'unknown-kind-code', type: EVENT.MESSAGE_ADD, payload: rawMsg({ kind: 3 }) },
    { name: 'payload-trailing-garbage', type: EVENT.MESSAGE_ADD, payload: b4a.concat([rawMsg(), b4a.from([0x42])]) },
    // schemaVersion is the first payload byte (uint 1): patch it to 2
    { name: 'genesis-schema-version-2', type: EVENT.WORKSPACE_GENESIS, payload: mutate(validGenesis, buf => { buf[0] = 2 }) }
  )

  return {
    memberBinding: {
      proofHex: hex(bindingProof),
      undomainedProofHex: hex(undomainedBindingProof)
    },
    events: events.map(({ def, encoded }) => ({ name: def.name, encodedHex: hex(encoded) })),
    bad: bad.map(v => {
      if (v.pad) return { name: v.name, expect: v.expect, pad: v.pad }
      return { name: v.name, expect: v.expect, encodedHex: hex(v.encoded) }
    }),
    badPayloads: badPayloads.map(v => ({ name: v.name, type: v.type, payloadHex: hex(v.payload) }))
  }
}

function serializePayload (payload) {
  const out = {}
  for (const [k, v] of Object.entries(payload)) {
    out[k] = b4a.isBuffer(v) ? { $hex: hex(v) } : v
  }
  return out
}

export function deserializePayload (payload) {
  const out = {}
  for (const [k, v] of Object.entries(payload)) {
    out[k] = v && typeof v === 'object' && '$hex' in v ? b4a.from(v.$hex, 'hex') : v
  }
  return out
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const vectors = {
    deterministic: await buildDeterministic(),
    attested: await buildAttested()
  }
  const json = JSON.stringify(vectors, null, 2) + '\n'
  if (process.argv.includes('--write')) {
    const file = fileURLToPath(new URL('./vectors/v1.json', import.meta.url))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, json)
    console.error(`wrote ${file} (${json.length} bytes)`)
  } else {
    process.stdout.write(json)
  }
}
