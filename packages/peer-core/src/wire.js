import b4a from 'b4a'
import z32 from 'z32'
import { LIMITS, isRole, isActorKind } from '@orchard/protocol'

const INVITE_PREFIX = 'orchard:'
const BINDING_REQUEST_VERSION = 2 // v2: adds single-use nonce + issuedAtMs

// One bootstrap grammar for every shell: undefined/'' and the literal
// 'public' mean "use the public DHT" (hyperswarm's default); anything else
// is a comma-separated host:port list.
export function parseBootstrap (spec) {
  if (spec === undefined || spec === null || spec === '' || spec === 'public') return undefined
  if (typeof spec !== 'string') throw new Error('bootstrap must be a string')
  const nodes = spec.split(',').map(s => s.trim()).filter(Boolean)
  if (nodes.length === 0) return undefined
  for (const node of nodes) {
    const idx = node.lastIndexOf(':')
    const port = Number(node.slice(idx + 1))
    if (idx < 1 || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`invalid bootstrap node '${node}' — expected host:port or the literal 'public'`)
    }
  }
  return nodes
}

// The invite carries the read capability (workspace key + encryption key).
// Anyone holding it can replicate and decrypt history — share it over a
// secure channel only. Blind-pairing invites (PLAN 9) replace this at M3.
export function encodeInvite ({ key, encryptionKey }) {
  return INVITE_PREFIX + z32.encode(key) + ':' + z32.encode(encryptionKey)
}

export function decodeInvite (invite) {
  try {
    if (typeof invite !== 'string' || !invite.startsWith(INVITE_PREFIX)) throw new Error()
    const parts = invite.slice(INVITE_PREFIX.length).split(':')
    if (parts.length !== 2) throw new Error()
    const key = z32.decode(parts[0])
    const encryptionKey = z32.decode(parts[1])
    if (key.byteLength !== 32 || encryptionKey.byteLength !== 32) throw new Error()
    return { key, encryptionKey }
  } catch {
    throw new Error('invalid orchard invite code')
  }
}

export function serializeBindingRequest ({ binding, bindingProof }) {
  return JSON.stringify({
    orchardBindingRequest: BINDING_REQUEST_VERSION,
    workspaceId: b4a.toString(binding.workspaceId, 'hex'),
    identityKey: b4a.toString(binding.identityKey, 'hex'),
    deviceKey: b4a.toString(binding.deviceKey, 'hex'),
    writerKey: b4a.toString(binding.writerKey, 'hex'),
    role: binding.role,
    actorKind: binding.actorKind,
    displayName: binding.displayName,
    nonce: b4a.toString(binding.nonce, 'hex'),
    issuedAtMs: binding.issuedAtMs,
    proof: b4a.toString(bindingProof, 'hex')
  })
}

export function parseBindingRequest (input) {
  try {
    const raw = typeof input === 'string' ? JSON.parse(input) : input
    if (raw.orchardBindingRequest !== BINDING_REQUEST_VERSION) throw new Error()
    const key32 = field => {
      const buf = b4a.from(raw[field], 'hex')
      if (buf.byteLength !== 32) throw new Error()
      return buf
    }
    const proof = b4a.from(raw.proof, 'hex')
    if (proof.byteLength === 0 || proof.byteLength > LIMITS.MAX_PROOF_BYTES) throw new Error()
    if (!isRole(raw.role) || !isActorKind(raw.actorKind)) throw new Error()
    if (typeof raw.displayName !== 'string') throw new Error()
    const nonce = b4a.from(raw.nonce, 'hex')
    if (nonce.byteLength !== 16) throw new Error()
    if (!Number.isSafeInteger(raw.issuedAtMs) || raw.issuedAtMs < 0 ||
      raw.issuedAtMs > LIMITS.MAX_TIMESTAMP_MS) throw new Error()
    return {
      binding: {
        workspaceId: key32('workspaceId'),
        identityKey: key32('identityKey'),
        deviceKey: key32('deviceKey'),
        writerKey: key32('writerKey'),
        role: raw.role,
        actorKind: raw.actorKind,
        displayName: raw.displayName,
        nonce,
        issuedAtMs: raw.issuedAtMs
      },
      bindingProof: proof
    }
  } catch {
    throw new Error('invalid binding request')
  }
}
