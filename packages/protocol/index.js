import b4a from 'b4a'
import c from 'compact-encoding'
import crypto from 'hypercore-crypto'
import IdentityKey from 'keet-identity-key'
import z32 from 'z32'

export const PROTOCOL_VERSION = 1

export const EVENT = {
  WORKSPACE_GENESIS: 1,
  CHANNEL_CREATE: 2,
  MEMBER_ADD: 3,
  MEMBER_REMOVE: 4,
  MESSAGE_ADD: 5,
  // 6-7 reserved: invite.create/invite.revoke were dropped when reads became
  // a bearer capability (docs/decisions/0001). Never reuse these tags.
  PROFILE_SET: 8
}

export const ROLE = { OWNER: 1, ADMIN: 2, WRITER: 3, READER: 4 }

export const ACTOR_KIND = { HUMAN: 1, AGENT: 2, SERVICE: 3 }

export const LIMITS = {
  MAX_EVENT_BYTES: 65536,
  MAX_TEXT_BYTES: 32768,
  MAX_CHANNEL_ID_LENGTH: 32,
  MAX_CHANNEL_NAME_LENGTH: 64,
  MAX_DISPLAY_NAME_LENGTH: 64,
  MAX_WORKSPACE_NAME_LENGTH: 64,
  MAX_MEDIA_TYPE_LENGTH: 64,
  MAX_TARGETS: 16,
  MAX_TARGET_LENGTH: 80,
  MAX_LABELS: 8,
  MAX_LABEL_KEY_LENGTH: 32,
  MAX_LABEL_VALUE_LENGTH: 256,
  MAX_ID_STRING_LENGTH: 64,
  MAX_PROOF_BYTES: 2048,
  MAX_REASON_LENGTH: 256,
  MAX_TIMESTAMP_MS: 8640000000000000 // max valid JS Date; larger values are unrenderable
}

const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const MESSAGE_KIND_TO_CODE = { text: 1, system: 2 }
const MESSAGE_CODE_TO_KIND = { 1: 'text', 2: 'system' }

export class ProtocolError extends Error {
  constructor (message) {
    super(message)
    this.name = 'ProtocolError'
    this.code = 'ORCHARD_PROTOCOL_ERROR'
  }
}

function bail (message) {
  throw new ProtocolError(message)
}

// --- primitive encoders -----------------------------------------------------

function fixed (n) {
  return {
    preencode (state) {
      state.end += n
    },
    encode (state, value) {
      if (!b4a.isBuffer(value) || value.byteLength !== n) bail(`expected ${n}-byte buffer`)
      state.buffer.set(value, state.start)
      state.start += n
    },
    decode (state) {
      if (state.end - state.start < n) bail(`short read for ${n}-byte field`)
      const value = b4a.from(state.buffer.subarray(state.start, state.start + n))
      state.start += n
      return value
    }
  }
}

const fixed16 = fixed(16)
const fixed32 = fixed(32)

function boundedString (limit, label) {
  return {
    preencode (state, value) {
      check(typeof value === 'string', `${label} must be a string`)
      check(b4a.byteLength(value) <= limit, `${label} exceeds ${limit} bytes`)
      c.string.preencode(state, value)
    },
    encode (state, value) {
      c.string.encode(state, value)
    },
    decode (state) {
      const value = c.string.decode(state)
      check(b4a.byteLength(value) <= limit, `${label} exceeds ${limit} bytes`)
      return value
    }
  }
}

function boundedBuffer (limit, label) {
  return {
    preencode (state, value) {
      check(b4a.isBuffer(value), `${label} must be a buffer`)
      check(value.byteLength <= limit, `${label} exceeds ${limit} bytes`)
      c.buffer.preencode(state, value)
    },
    encode (state, value) {
      c.buffer.encode(state, value)
    },
    decode (state) {
      const value = c.buffer.decode(state)
      check(value !== null && value.byteLength <= limit, `${label} exceeds ${limit} bytes`)
      return value
    }
  }
}

// nullable id strings ('' on the wire means null)
const optionalId = {
  preencode (state, value) {
    const v = value ?? ''
    check(typeof v === 'string' && b4a.byteLength(v) <= LIMITS.MAX_ID_STRING_LENGTH, 'id string too long')
    c.string.preencode(state, v)
  },
  encode (state, value) {
    c.string.encode(state, value ?? '')
  },
  decode (state) {
    const v = c.string.decode(state)
    check(b4a.byteLength(v) <= LIMITS.MAX_ID_STRING_LENGTH, 'id string too long')
    return v === '' ? null : v
  }
}

function check (cond, message) {
  if (!cond) bail(message)
}

// --- payload codecs ---------------------------------------------------------

const genesisPayload = {
  preencode (state, p) {
    validateGenesis(p)
    c.uint.preencode(state, p.schemaVersion)
    boundedString(LIMITS.MAX_WORKSPACE_NAME_LENGTH, 'workspaceName').preencode(state, p.workspaceName)
    boundedString(LIMITS.MAX_DISPLAY_NAME_LENGTH, 'displayName').preencode(state, p.displayName)
    c.uint.preencode(state, p.actorKind)
  },
  encode (state, p) {
    c.uint.encode(state, p.schemaVersion)
    c.string.encode(state, p.workspaceName)
    c.string.encode(state, p.displayName)
    c.uint.encode(state, p.actorKind)
  },
  decode (state) {
    const p = {
      schemaVersion: c.uint.decode(state),
      workspaceName: boundedString(LIMITS.MAX_WORKSPACE_NAME_LENGTH, 'workspaceName').decode(state),
      displayName: boundedString(LIMITS.MAX_DISPLAY_NAME_LENGTH, 'displayName').decode(state),
      actorKind: c.uint.decode(state)
    }
    validateGenesis(p)
    return p
  }
}

function validateGenesis (p) {
  check(Number.isInteger(p.schemaVersion) && p.schemaVersion >= 1, 'invalid schemaVersion')
  check(typeof p.workspaceName === 'string' && p.workspaceName.length > 0, 'workspaceName required')
  check(isActorKind(p.actorKind), 'invalid actorKind')
}

const channelCreatePayload = {
  preencode (state, p) {
    validateChannelCreate(p)
    c.string.preencode(state, p.channelId)
    boundedString(LIMITS.MAX_CHANNEL_NAME_LENGTH, 'channel name').preencode(state, p.name)
  },
  encode (state, p) {
    c.string.encode(state, p.channelId)
    c.string.encode(state, p.name)
  },
  decode (state) {
    const p = {
      channelId: c.string.decode(state),
      name: boundedString(LIMITS.MAX_CHANNEL_NAME_LENGTH, 'channel name').decode(state)
    }
    validateChannelCreate(p)
    return p
  }
}

function validateChannelCreate (p) {
  check(validateChannelId(p.channelId), 'invalid channelId')
  check(typeof p.name === 'string' && p.name.length > 0, 'channel name required')
}

const memberAddPayload = {
  preencode (state, p) {
    validateMemberAdd(p)
    fixed32.preencode(state, p.identityKey)
    fixed32.preencode(state, p.deviceKey)
    fixed32.preencode(state, p.writerKey)
    c.uint.preencode(state, p.role)
    c.uint.preencode(state, p.actorKind)
    boundedString(LIMITS.MAX_DISPLAY_NAME_LENGTH, 'displayName').preencode(state, p.displayName)
    boundedBuffer(LIMITS.MAX_PROOF_BYTES, 'bindingProof').preencode(state, p.bindingProof)
  },
  encode (state, p) {
    fixed32.encode(state, p.identityKey)
    fixed32.encode(state, p.deviceKey)
    fixed32.encode(state, p.writerKey)
    c.uint.encode(state, p.role)
    c.uint.encode(state, p.actorKind)
    c.string.encode(state, p.displayName)
    c.buffer.encode(state, p.bindingProof)
  },
  decode (state) {
    const p = {
      identityKey: fixed32.decode(state),
      deviceKey: fixed32.decode(state),
      writerKey: fixed32.decode(state),
      role: c.uint.decode(state),
      actorKind: c.uint.decode(state),
      displayName: boundedString(LIMITS.MAX_DISPLAY_NAME_LENGTH, 'displayName').decode(state),
      bindingProof: boundedBuffer(LIMITS.MAX_PROOF_BYTES, 'bindingProof').decode(state)
    }
    validateMemberAdd(p)
    return p
  }
}

function validateMemberAdd (p) {
  check(isRole(p.role), 'invalid role')
  check(isActorKind(p.actorKind), 'invalid actorKind')
  check(typeof p.displayName === 'string', 'displayName required')
}

const memberRemovePayload = {
  preencode (state, p) {
    fixed32.preencode(state, p.identityKey)
    boundedString(LIMITS.MAX_REASON_LENGTH, 'reason').preencode(state, p.reason ?? '')
  },
  encode (state, p) {
    fixed32.encode(state, p.identityKey)
    c.string.encode(state, p.reason ?? '')
  },
  decode (state) {
    return {
      identityKey: fixed32.decode(state),
      reason: boundedString(LIMITS.MAX_REASON_LENGTH, 'reason').decode(state)
    }
  }
}

const labelPair = {
  preencode (state, l) {
    boundedString(LIMITS.MAX_LABEL_KEY_LENGTH, 'label key').preencode(state, l.key)
    boundedString(LIMITS.MAX_LABEL_VALUE_LENGTH, 'label value').preencode(state, l.value)
  },
  encode (state, l) {
    c.string.encode(state, l.key)
    c.string.encode(state, l.value)
  },
  decode (state) {
    return {
      key: boundedString(LIMITS.MAX_LABEL_KEY_LENGTH, 'label key').decode(state),
      value: boundedString(LIMITS.MAX_LABEL_VALUE_LENGTH, 'label value').decode(state)
    }
  }
}

const targetString = boundedString(LIMITS.MAX_TARGET_LENGTH, 'target')
const labelArray = c.array(labelPair)
const targetArray = c.array(targetString)

const messagePayload = {
  preencode (state, p) {
    validateMessage(p)
    c.string.preencode(state, p.channelId)
    c.uint.preencode(state, MESSAGE_KIND_TO_CODE[p.kind])
    boundedString(LIMITS.MAX_MEDIA_TYPE_LENGTH, 'mediaType').preencode(state, p.mediaType)
    c.string.preencode(state, p.text)
    targetArray.preencode(state, p.targets)
    optionalId.preencode(state, p.replyTo)
    optionalId.preencode(state, p.threadId)
    optionalId.preencode(state, p.correlationId)
    labelArray.preencode(state, labelEntries(p.labels))
  },
  encode (state, p) {
    c.string.encode(state, p.channelId)
    c.uint.encode(state, MESSAGE_KIND_TO_CODE[p.kind])
    c.string.encode(state, p.mediaType)
    c.string.encode(state, p.text)
    targetArray.encode(state, p.targets)
    optionalId.encode(state, p.replyTo)
    optionalId.encode(state, p.threadId)
    optionalId.encode(state, p.correlationId)
    labelArray.encode(state, labelEntries(p.labels))
  },
  decode (state) {
    const channelId = c.string.decode(state)
    const kindCode = c.uint.decode(state)
    const p = {
      channelId,
      kind: MESSAGE_CODE_TO_KIND[kindCode],
      mediaType: boundedString(LIMITS.MAX_MEDIA_TYPE_LENGTH, 'mediaType').decode(state),
      text: c.string.decode(state),
      targets: targetArray.decode(state),
      replyTo: optionalId.decode(state),
      threadId: optionalId.decode(state),
      correlationId: optionalId.decode(state),
      labels: labelsFromEntries(labelArray.decode(state))
    }
    check(p.kind !== undefined, 'invalid message kind')
    validateMessage(p)
    return p
  }
}

function labelEntries (labels) {
  const entries = Object.entries(labels ?? {})
    .map(([key, value]) => ({ key, value: String(value) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return entries
}

function labelsFromEntries (entries) {
  const labels = {}
  for (const { key, value } of entries) labels[key] = value
  return labels
}

function validateMessage (p) {
  check(validateChannelId(p.channelId), 'invalid channelId')
  check(p.kind === 'text' || p.kind === 'system', 'invalid message kind')
  check(typeof p.mediaType === 'string' && p.mediaType.length > 0, 'mediaType required')
  check(typeof p.text === 'string', 'text required')
  check(b4a.byteLength(p.text) <= LIMITS.MAX_TEXT_BYTES, `text exceeds ${LIMITS.MAX_TEXT_BYTES} bytes`)
  check(Array.isArray(p.targets) && p.targets.length <= LIMITS.MAX_TARGETS, 'too many targets')
  for (const target of p.targets) {
    check(typeof target === 'string' && target.length > 0 && b4a.byteLength(target) <= LIMITS.MAX_TARGET_LENGTH, 'invalid target')
  }
  const entries = Object.entries(p.labels ?? {})
  check(entries.length <= LIMITS.MAX_LABELS, 'too many labels')
}

const PAYLOAD_CODECS = {
  [EVENT.WORKSPACE_GENESIS]: genesisPayload,
  [EVENT.CHANNEL_CREATE]: channelCreatePayload,
  [EVENT.MEMBER_ADD]: memberAddPayload,
  [EVENT.MEMBER_REMOVE]: memberRemovePayload,
  [EVENT.MESSAGE_ADD]: messagePayload
}

function payloadCodec (type) {
  const codec = PAYLOAD_CODECS[type]
  if (!codec) bail(`unknown event type ${type}`)
  return codec
}

export function encodePayload (type, payload) {
  return encodeWith(payloadCodec(type), payload)
}

export function decodePayload (type, buffer) {
  return decodeWith(payloadCodec(type), buffer)
}

// --- event envelope ---------------------------------------------------------

const unsignedEventEncoding = {
  preencode (state, e) {
    c.uint.preencode(state, e.version)
    fixed32.preencode(state, e.workspaceId)
    fixed16.preencode(state, e.eventId)
    c.uint.preencode(state, e.type)
    fixed32.preencode(state, e.authorIdentity)
    fixed32.preencode(state, e.authorDevice)
    fixed32.preencode(state, e.writerKey)
    c.uint.preencode(state, e.createdAtMs)
    c.buffer.preencode(state, e.payload)
  },
  encode (state, e) {
    c.uint.encode(state, e.version)
    fixed32.encode(state, e.workspaceId)
    fixed16.encode(state, e.eventId)
    c.uint.encode(state, e.type)
    fixed32.encode(state, e.authorIdentity)
    fixed32.encode(state, e.authorDevice)
    fixed32.encode(state, e.writerKey)
    c.uint.encode(state, e.createdAtMs)
    c.buffer.encode(state, e.payload)
  },
  decode (state) {
    return {
      version: c.uint.decode(state),
      workspaceId: fixed32.decode(state),
      eventId: fixed16.decode(state),
      type: c.uint.decode(state),
      authorIdentity: fixed32.decode(state),
      authorDevice: fixed32.decode(state),
      writerKey: fixed32.decode(state),
      createdAtMs: c.uint.decode(state),
      payload: c.buffer.decode(state) ?? b4a.alloc(0)
    }
  }
}

const signedEventEncoding = {
  preencode (state, e) {
    unsignedEventEncoding.preencode(state, e)
    boundedBuffer(LIMITS.MAX_PROOF_BYTES, 'proof').preencode(state, e.proof)
  },
  encode (state, e) {
    unsignedEventEncoding.encode(state, e)
    c.buffer.encode(state, e.proof)
  },
  decode (state) {
    const e = unsignedEventEncoding.decode(state)
    e.proof = boundedBuffer(LIMITS.MAX_PROOF_BYTES, 'proof').decode(state)
    return e
  }
}

function encodeWith (codec, value) {
  try {
    return c.encode(codec, value)
  } catch (err) {
    if (err instanceof ProtocolError) throw err
    bail(`encode failed: ${err.message}`)
  }
}

function decodeWith (codec, buffer) {
  check(b4a.isBuffer(buffer), 'expected buffer')
  try {
    return c.decode(codec, buffer)
  } catch (err) {
    if (err instanceof ProtocolError) throw err
    bail(`decode failed: ${err.message}`)
  }
}

export function encodeUnsignedEvent (event) {
  validateEnvelope(event)
  return encodeWith(unsignedEventEncoding, event)
}

export function encodeEvent (event) {
  validateEnvelope(event)
  check(b4a.isBuffer(event.proof) && event.proof.byteLength > 0, 'proof required')
  const buf = encodeWith(signedEventEncoding, event)
  check(buf.byteLength <= LIMITS.MAX_EVENT_BYTES, `event exceeds ${LIMITS.MAX_EVENT_BYTES} bytes`)
  return buf
}

export function decodeEvent (buffer) {
  check(b4a.isBuffer(buffer), 'expected buffer')
  check(buffer.byteLength <= LIMITS.MAX_EVENT_BYTES, `event exceeds ${LIMITS.MAX_EVENT_BYTES} bytes`)
  const event = decodeWith(signedEventEncoding, buffer)
  validateEnvelope(event)
  return event
}

function validateEnvelope (event) {
  check(event.version === PROTOCOL_VERSION, `unsupported protocol version ${event.version}; upgrade required`)
  check(PAYLOAD_CODECS[event.type] !== undefined, `unknown event type ${event.type}`)
  check(b4a.isBuffer(event.workspaceId) && event.workspaceId.byteLength === 32, 'invalid workspaceId')
  check(b4a.isBuffer(event.eventId) && event.eventId.byteLength === 16, 'invalid eventId')
  check(b4a.isBuffer(event.authorIdentity) && event.authorIdentity.byteLength === 32, 'invalid authorIdentity')
  check(b4a.isBuffer(event.authorDevice) && event.authorDevice.byteLength === 32, 'invalid authorDevice')
  check(b4a.isBuffer(event.writerKey) && event.writerKey.byteLength === 32, 'invalid writerKey')
  check(Number.isSafeInteger(event.createdAtMs) && event.createdAtMs >= 0 &&
    event.createdAtMs <= LIMITS.MAX_TIMESTAMP_MS, 'invalid createdAtMs')
  check(b4a.isBuffer(event.payload), 'invalid payload')
}

// --- identity / signing -----------------------------------------------------

export function createEventId () {
  return crypto.randomBytes(16)
}

export async function createActor ({ mnemonic, seed, deviceSeed } = {}) {
  if (!mnemonic && !seed) mnemonic = IdentityKey.generateMnemonic()
  const identity = await IdentityKey.from(mnemonic ? { mnemonic } : { seed })
  const deviceKeyPair = crypto.keyPair(deviceSeed ?? undefined)
  const bootstrapProof = await identity.bootstrap(deviceKeyPair.publicKey)
  const actor = {
    identityPublicKey: b4a.from(identity.identityPublicKey),
    deviceKeyPair,
    bootstrapProof,
    mnemonic: mnemonic ?? null
  }
  if (typeof identity.clear === 'function') identity.clear()
  return actor
}

export function buildEvent ({ workspaceId, type, writerKey, payload, actor, createdAtMs = Date.now(), eventId = createEventId() }) {
  const payloadBuf = encodePayload(type, payload)
  const unsigned = {
    version: PROTOCOL_VERSION,
    workspaceId,
    eventId,
    type,
    authorIdentity: actor.identityPublicKey,
    authorDevice: actor.deviceKeyPair.publicKey,
    writerKey,
    createdAtMs,
    payload: payloadBuf
  }
  const unsignedBytes = encodeUnsignedEvent(unsigned)
  const proof = IdentityKey.attestData(unsignedBytes, actor.deviceKeyPair, actor.bootstrapProof)
  const event = { ...unsigned, proof }
  encodeEvent(event) // enforce size limits before the event escapes
  return event
}

export function verifyEvent (event) {
  let unsignedBytes
  try {
    const { proof, ...unsigned } = event
    if (!b4a.isBuffer(proof) || proof.byteLength === 0) return null
    unsignedBytes = encodeUnsignedEvent(unsigned)
  } catch {
    return null
  }
  let info = null
  try {
    info = IdentityKey.verify(event.proof, unsignedBytes, {
      expectedIdentity: event.authorIdentity,
      expectedDevice: event.authorDevice
    })
  } catch {
    return null
  }
  if (!info) return null
  if (!b4a.equals(info.identityPublicKey, event.authorIdentity)) return null
  if (!b4a.equals(info.devicePublicKey, event.authorDevice)) return null
  return info
}

// --- member binding ---------------------------------------------------------

const memberBindingEncoding = {
  preencode (state, m) {
    fixed32.preencode(state, m.workspaceId)
    fixed32.preencode(state, m.identityKey)
    fixed32.preencode(state, m.deviceKey)
    fixed32.preencode(state, m.writerKey)
    c.uint.preencode(state, m.role)
    c.uint.preencode(state, m.actorKind)
    boundedString(LIMITS.MAX_DISPLAY_NAME_LENGTH, 'displayName').preencode(state, m.displayName ?? '')
  },
  encode (state, m) {
    fixed32.encode(state, m.workspaceId)
    fixed32.encode(state, m.identityKey)
    fixed32.encode(state, m.deviceKey)
    fixed32.encode(state, m.writerKey)
    c.uint.encode(state, m.role)
    c.uint.encode(state, m.actorKind)
    c.string.encode(state, m.displayName ?? '')
  },
  decode (state) {
    return {
      workspaceId: fixed32.decode(state),
      identityKey: fixed32.decode(state),
      deviceKey: fixed32.decode(state),
      writerKey: fixed32.decode(state),
      role: c.uint.decode(state),
      actorKind: c.uint.decode(state),
      displayName: boundedString(LIMITS.MAX_DISPLAY_NAME_LENGTH, 'displayName').decode(state)
    }
  }
}

export function encodeMemberBinding (binding) {
  check(isRole(binding.role), 'invalid role')
  check(isActorKind(binding.actorKind), 'invalid actorKind')
  return encodeWith(memberBindingEncoding, binding)
}

export function attestMemberBinding (binding, actor) {
  const bytes = encodeMemberBinding(binding)
  return IdentityKey.attestData(bytes, actor.deviceKeyPair, actor.bootstrapProof)
}

export function verifyMemberBinding (binding, proof) {
  let bytes
  try {
    bytes = encodeMemberBinding(binding)
  } catch {
    return null
  }
  let info = null
  try {
    info = IdentityKey.verify(proof, bytes, {
      expectedIdentity: binding.identityKey,
      expectedDevice: binding.deviceKey
    })
  } catch {
    return null
  }
  if (!info) return null
  if (!b4a.equals(info.identityPublicKey, binding.identityKey)) return null
  if (!b4a.equals(info.devicePublicKey, binding.deviceKey)) return null
  return info
}

// --- misc helpers -----------------------------------------------------------

export function validateChannelId (channelId) {
  return typeof channelId === 'string' && CHANNEL_ID_RE.test(channelId)
}

export function fingerprint (key) {
  check(b4a.isBuffer(key) && key.byteLength >= 16, 'invalid key')
  return z32.encode(key).slice(0, 12)
}

export function isRole (role) {
  return role === ROLE.OWNER || role === ROLE.ADMIN || role === ROLE.WRITER || role === ROLE.READER
}

export function isActorKind (kind) {
  return kind === ACTOR_KIND.HUMAN || kind === ACTOR_KIND.AGENT || kind === ACTOR_KIND.SERVICE
}

export function canWrite (role) {
  return role === ROLE.OWNER || role === ROLE.ADMIN || role === ROLE.WRITER
}

export function canManageMembers (role) {
  return role === ROLE.OWNER || role === ROLE.ADMIN
}
