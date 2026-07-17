import { EventEmitter } from 'events'
import b4a from 'b4a'
import Autobase from 'autobase'
import Hyperbee from 'hyperbee'
import {
  EVENT,
  ROLE,
  buildEvent,
  encodeEvent,
  decodeEvent,
  decodePayload,
  verifyEvent,
  verifyMemberBinding,
  attestMemberBinding,
  createBindingNonce,
  validateChannelId,
  isRole,
  canWrite,
  canManageMembers
} from '@orchard/protocol'
import { K, hex, unhex, getValue, listRange } from './view.js'

const toHexOrNull = value => {
  if (!value) return null
  return typeof value === 'string' ? value : hex(value)
}

// Deterministic security kernel. Every rule here runs identically on every peer;
// no wall clock, filesystem, or network state may influence acceptance.
async function applyEvents (nodes, view, host, ctx) {
  for (const node of nodes) {
    let event, payload
    try {
      event = decodeEvent(node.value)
      payload = decodePayload(event.type, event.payload)
    } catch {
      continue // malformed input fails closed
    }
    if (!verifyEvent(event)) continue
    if (!b4a.equals(event.writerKey, node.from.key)) continue // writer must sign for its own core
    const workspaceId = ctx.getWorkspaceId()
    if (!workspaceId || !b4a.equals(event.workspaceId, workspaceId)) continue
    const eventIdHex = hex(event.eventId)
    if (await view.get(K.seen(eventIdHex))) continue

    if (event.type === EVENT.WORKSPACE_GENESIS) {
      // root of trust: genesis is only accepted from the Autobase bootstrap
      // core, whose key IS the workspace id — no other writer can mint one
      if (!b4a.equals(event.writerKey, workspaceId)) continue
      await applyGenesis(event, payload, view)
    } else {
      const author = await getAuthor(view, event)
      if (!author) continue // unknown, removed, or key-mismatched authors are dropped
      switch (event.type) {
        case EVENT.CHANNEL_CREATE:
          await applyChannelCreate(event, payload, view, author)
          break
        case EVENT.MEMBER_ADD:
          await applyMemberAdd(event, payload, view, host, author, workspaceId)
          break
        case EVENT.MEMBER_REMOVE:
          await applyMemberRemove(payload, view, host, author)
          break
        case EVENT.MESSAGE_ADD:
          await applyMessage(event, payload, view, author, eventIdHex)
          break
        default:
          // unreachable in v1: decodeEvent rejects unknown types before the
          // switch. Kept as a fail-closed guard; NOT seen-marked, so a future
          // version that understands the type can still apply it on rebuild.
          continue
      }
    }
    await view.put(K.seen(eventIdHex), 1)
  }
}

async function getAuthor (view, event) {
  const identityHex = await getValue(view, K.memberByWriter(hex(event.writerKey)))
  if (!identityHex) return null
  const member = await getValue(view, K.memberByIdentity(identityHex))
  if (!member || !member.active) return null
  if (member.writer !== hex(event.writerKey)) return null // stale core after re-admission
  if (member.identity !== hex(event.authorIdentity)) return null
  if (member.device !== hex(event.authorDevice)) return null
  return member
}

async function applyGenesis (event, payload, view) {
  if (await view.get(K.workspace())) return // first genesis wins
  const identityHex = hex(event.authorIdentity)
  await view.put(K.workspace(), {
    workspaceId: hex(event.workspaceId),
    name: payload.workspaceName,
    schemaVersion: payload.schemaVersion,
    owner: identityHex,
    createdAtMs: event.createdAtMs
  })
  await view.put(K.memberByIdentity(identityHex), {
    identity: identityHex,
    device: hex(event.authorDevice),
    writer: hex(event.writerKey),
    role: ROLE.OWNER,
    actorKind: payload.actorKind,
    displayName: payload.displayName,
    active: true,
    addedAtMs: event.createdAtMs
  })
  await view.put(K.memberByWriter(hex(event.writerKey)), identityHex)
  await view.put(K.channel('main'), {
    channelId: 'main',
    name: 'main',
    createdBy: identityHex,
    createdAtMs: event.createdAtMs
  })
  await view.put(K.meta(), { nextSeq: 0 })
}

async function applyChannelCreate (event, payload, view, author) {
  if (!canWrite(author.role)) return
  if (!validateChannelId(payload.channelId)) return
  if (await view.get(K.channel(payload.channelId))) return
  await view.put(K.channel(payload.channelId), {
    channelId: payload.channelId,
    name: payload.name || payload.channelId,
    createdBy: author.identity,
    createdAtMs: event.createdAtMs
  })
}

async function applyMemberAdd (event, payload, view, host, author, workspaceId) {
  if (!canManageMembers(author.role)) return
  if (!isRole(payload.role) || payload.role === ROLE.OWNER) return // OWNER exists only via genesis
  const identityHex = hex(payload.identityKey)
  const writerHex = hex(payload.writerKey)
  const existing = await getValue(view, K.memberByIdentity(identityHex))
  if (existing && existing.active) return // active members are never rebound via member.add
  // a writer core is bound at most once, EVER — including back to the same
  // identity. Re-binding a removed member's old core would retroactively
  // accept events they appended (and withheld) while removed, defeating
  // write revocation. Re-admission requires a never-before-bound core
  // (ADR 0003; Peer.rejoinWorkspace mints one).
  if (await view.get(K.memberByWriter(writerHex))) return
  // one admission per candidate-signed binding: a consumed nonce can never be
  // replayed, so re-admission always requires fresh candidate consent
  const nonceHex = hex(payload.bindingNonce)
  if (await view.get(K.bindingNonce(nonceHex))) return
  const binding = {
    workspaceId,
    identityKey: payload.identityKey,
    deviceKey: payload.deviceKey,
    writerKey: payload.writerKey,
    role: payload.role,
    actorKind: payload.actorKind,
    displayName: payload.displayName,
    nonce: payload.bindingNonce,
    issuedAtMs: payload.bindingIssuedAtMs
  }
  // candidate consent: the admitted keys/role must be attested by the candidate itself
  if (!verifyMemberBinding(binding, payload.bindingProof)) return
  await view.put(K.bindingNonce(nonceHex), 1)
  await view.put(K.memberByIdentity(identityHex), {
    identity: identityHex,
    device: hex(payload.deviceKey),
    writer: writerHex,
    role: payload.role,
    actorKind: payload.actorKind,
    displayName: payload.displayName,
    active: true,
    addedBy: author.identity,
    addedAtMs: event.createdAtMs
  })
  await view.put(K.memberByWriter(writerHex), identityHex)
  if (canWrite(payload.role)) {
    await host.addWriter(payload.writerKey, { indexer: false })
  }
}

async function applyMemberRemove (payload, view, host, author) {
  if (!canManageMembers(author.role)) return
  const identityHex = hex(payload.identityKey)
  const member = await getValue(view, K.memberByIdentity(identityHex))
  if (!member || !member.active) return
  if (member.role === ROLE.OWNER) return // the owner cannot be removed
  await view.put(K.memberByIdentity(identityHex), {
    ...member,
    active: false,
    removedBy: author.identity,
    removeReason: payload.reason || ''
  })
  if (canWrite(member.role)) {
    const writerKey = unhex(member.writer)
    if (host.removeable(writerKey)) await host.removeWriter(writerKey)
  }
}

async function applyMessage (event, payload, view, author, eventIdHex) {
  if (!canWrite(author.role)) return
  // 'system' is reserved authority (ADR 0006): only owner/admin may author it,
  // and clients must still render it as coming from that member, not the app
  if (payload.kind === 'system' && !canManageMembers(author.role)) return
  if (!(await view.get(K.channel(payload.channelId)))) return
  const meta = (await getValue(view, K.meta())) ?? { nextSeq: 0 }
  const seq = meta.nextSeq
  await view.put(K.message(payload.channelId, seq), {
    seq,
    eventId: eventIdHex,
    channelId: payload.channelId,
    kind: payload.kind,
    mediaType: payload.mediaType,
    text: payload.text,
    targets: payload.targets,
    replyTo: toHexOrNull(payload.replyTo),
    threadId: toHexOrNull(payload.threadId),
    correlationId: toHexOrNull(payload.correlationId),
    labels: payload.labels,
    author: author.identity,
    authorDisplayName: author.displayName,
    actorKind: author.actorKind,
    writer: author.writer,
    createdAtMs: event.createdAtMs
  })
  await view.put(K.messageById(eventIdHex), { channelId: payload.channelId, seq })
  await view.put(K.meta(), { nextSeq: seq + 1 })
}

export class Workspace extends EventEmitter {
  constructor (store, { actor, key = null, encryptionKey, displayName = '', actorKind, writerKeyPair = null }) {
    super()
    if (!actor) throw new Error('workspace requires an actor')
    if (!encryptionKey) throw new Error('workspace requires an encryptionKey')
    this.actor = actor
    this.displayName = displayName
    this.actorKind = actorKind
    this.encryptionKey = encryptionKey
    const ctx = { getWorkspaceId: () => (this.base ? this.base.key : null) }
    this.base = new Autobase(store, key, {
      open: viewStore => new Hyperbee(viewStore.get('view'), {
        extension: false,
        keyEncoding: 'utf-8',
        valueEncoding: 'json'
      }),
      apply: (nodes, view, host) => applyEvents(nodes, view, host, ctx),
      valueEncoding: 'binary',
      encryptionKey,
      encrypt: true,
      // explicit local writer keypair: autobase pins its default local core
      // via bootstrap user data, so a rejoin (fresh writer after removal,
      // ADR 0003) must override it rather than rely on store namespacing
      keyPair: writerKeyPair
    })
    this.base.on('update', () => this.emit('update'))
  }

  static async create (store, { actor, encryptionKey, name, displayName, actorKind }) {
    const ws = new Workspace(store, { actor, key: null, encryptionKey, displayName, actorKind })
    await ws.ready()
    await ws._append(EVENT.WORKSPACE_GENESIS, {
      schemaVersion: 1,
      workspaceName: name,
      displayName,
      actorKind
    })
    return ws
  }

  static async open (store, { actor, key, encryptionKey, displayName = '', actorKind, writerKeyPair = null }) {
    const ws = new Workspace(store, { actor, key, encryptionKey, displayName, actorKind, writerKeyPair })
    await ws.ready()
    return ws
  }

  async ready () {
    await this.base.ready()
  }

  get key () {
    return this.base.key
  }

  get writerKey () {
    return this.base.local.key
  }

  get discoveryKey () {
    return this.base.discoveryKey
  }

  get writable () {
    return this.base.writable
  }

  get view () {
    return this.base.view
  }

  get capability () {
    return { key: this.base.key, encryptionKey: this.encryptionKey }
  }

  async update () {
    await this.base.update()
  }

  async close () {
    await this.base.close()
  }

  async _append (type, payload) {
    const event = buildEvent({
      workspaceId: this.key,
      type,
      writerKey: this.writerKey,
      payload,
      actor: this.actor
    })
    await this.base.append(encodeEvent(event))
    await this.base.update()
    return event
  }

  // candidate side of admission: attest workspace-scoped keys + requested role.
  // The nonce makes each request single-use (the kernel consumes it), so a
  // captured request cannot be replayed for re-admission without fresh consent.
  requestBinding ({ role = ROLE.WRITER } = {}) {
    const binding = {
      workspaceId: this.key,
      identityKey: this.actor.identityPublicKey,
      deviceKey: this.actor.deviceKeyPair.publicKey,
      writerKey: this.writerKey,
      role,
      actorKind: this.actorKind,
      displayName: this.displayName,
      nonce: createBindingNonce(),
      issuedAtMs: Date.now()
    }
    return { binding, bindingProof: attestMemberBinding(binding, this.actor) }
  }

  // local view of this peer's own membership record (null before admission)
  async _self () {
    await this.base.update()
    return getValue(this.view, K.memberByIdentity(hex(this.actor.identityPublicKey)))
  }

  async _requireManagementAuthority () {
    const me = await this._self()
    if (!me || !me.active || !canManageMembers(me.role)) {
      throw new Error('member management requires an active owner/admin membership')
    }
  }

  // admitter side: refuse locally before appending; the kernel re-checks everything
  async addMember ({ binding, bindingProof }) {
    if (!this.writable) throw new Error('workspace is not writable for this peer')
    await this._requireManagementAuthority()
    if (!b4a.equals(binding.workspaceId, this.key)) {
      throw new Error('binding is scoped to a different workspace')
    }
    if (!isRole(binding.role) || binding.role === ROLE.OWNER) {
      throw new Error('invalid role for admission')
    }
    if (!verifyMemberBinding(binding, bindingProof)) {
      throw new Error('member binding proof failed verification')
    }
    return this._append(EVENT.MEMBER_ADD, {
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
  }

  async removeMember (identityKey, { reason = '' } = {}) {
    if (!this.writable) throw new Error('workspace is not writable for this peer')
    await this._requireManagementAuthority()
    const target = await this.getMember(identityKey)
    if (!target) throw new Error('unknown member')
    if (!target.active) throw new Error('member is already removed')
    if (target.role === ROLE.OWNER) throw new Error('the owner cannot be removed')
    return this._append(EVENT.MEMBER_REMOVE, { identityKey, reason })
  }

  async createChannel (channelId, { name = '' } = {}) {
    if (!this.writable) throw new Error('workspace is not writable for this peer')
    if (!validateChannelId(channelId)) throw new Error(`invalid channel id: ${channelId}`)
    return this._append(EVENT.CHANNEL_CREATE, { channelId, name: name || channelId })
  }

  async sendMessage ({
    channelId = 'main',
    text,
    kind = 'text',
    mediaType = 'text/markdown',
    targets = ['*'],
    replyTo = null,
    threadId = null,
    correlationId = null,
    labels = {}
  }) {
    if (!this.writable) throw new Error('workspace is not writable for this peer')
    await this.base.update()
    if (!(await this.view.get(K.channel(channelId)))) {
      throw new Error(`unknown channel: ${channelId}`)
    }
    return this._append(EVENT.MESSAGE_ADD, {
      channelId,
      kind,
      mediaType,
      text,
      targets,
      replyTo,
      threadId,
      correlationId,
      labels
    })
  }

  async info () {
    await this.base.update()
    return getValue(this.view, K.workspace())
  }

  async listChannels () {
    await this.base.update()
    return listRange(this.view, K.channelPrefix())
  }

  async listMembers () {
    await this.base.update()
    return listRange(this.view, K.memberPrefix())
  }

  async getMember (identityKey) {
    await this.base.update()
    const identityHex = typeof identityKey === 'string' ? identityKey : hex(identityKey)
    return getValue(this.view, K.memberByIdentity(identityHex))
  }

  async listMessages (channelId, opts = {}) {
    await this.base.update()
    return listRange(this.view, K.messagePrefix(channelId), opts)
  }
}
