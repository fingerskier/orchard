#!/usr/bin/env node
// orchard-agent: long-running JSONL shell for AI/service peers.
// stdin:  one JSON op per line  {"op": "...", "id": "optional-correlation", ...}
// stdout: one JSON event per line {"event": "...", "id": "<echoed>", ...}
// stderr: human-readable logs only.
import process from 'node:process'
import readline from 'node:readline'
import { parseArgs } from 'node:util'
import b4a from 'b4a'
import {
  Peer,
  ROLE,
  ACTOR_KIND,
  fingerprint,
  decodeInvite,
  serializeBindingRequest,
  parseBootstrap
} from '@orchard/peer-core'

const ROLES = { admin: ROLE.ADMIN, writer: ROLE.WRITER, reader: ROLE.READER }

const { values } = parseArgs({
  options: {
    dir: { type: 'string' },
    bootstrap: { type: 'string' },
    offline: { type: 'boolean', default: false }
  }
})

const dir = values.dir ?? process.env.ORCHARD_DIR
if (!dir) {
  console.error('orchard-agent: --dir (or ORCHARD_DIR) is required')
  process.exit(1)
}

let bootstrap
try {
  bootstrap = parseBootstrap(values.bootstrap)
} catch (err) {
  console.error(`orchard-agent: ${err.message}`)
  process.exit(1)
}

const emit = event => console.log(JSON.stringify(event))

class AgentShell {
  constructor (peer) {
    this.peer = peer
    this.ws = null
    this.followed = new Map() // channelId -> max seq already emitted
    this.wasWritable = false
    this.pump = null
    this.pumping = false
  }

  async attach (ws) {
    this.ws = ws
    this.wasWritable = ws.writable
    if (!values.offline) {
      await this.peer.startNetworking({ bootstrap })
      console.error(`orchard-agent: swarm key ${b4a.toString(this.peer.swarm.keyPair.publicKey, 'hex').slice(0, 8)}`)
      this.peer.swarm.on('connection', conn => {
        console.error(`orchard-agent: peer connected ${b4a.toString(conn.remotePublicKey, 'hex').slice(0, 8)}`)
        conn.on('close', () => {
          console.error(`orchard-agent: peer disconnected ${b4a.toString(conn.remotePublicKey, 'hex').slice(0, 8)}`)
        })
      })
      await this.peer.joinSwarm(ws)
    }
    // poll: catches both replicated updates and local writable flips
    this.pump = setInterval(() => this._tick().catch(err => {
      if (err.message !== this._lastTickError) {
        this._lastTickError = err.message
        console.error(`orchard-agent: sync error: ${err.message}`)
      }
    }), 250)
    this.pump.unref?.()
  }

  async _tick () {
    if (!this.ws || this.pumping) return
    this.pumping = true
    try {
      await this.ws.update()
      if (!this.wasWritable && this.ws.writable) {
        this.wasWritable = true
        emit({ event: 'writable', workspaceId: b4a.toString(this.ws.key, 'hex') })
      } else if (this.wasWritable && !this.ws.writable) {
        // authority loss (e.g. this member was removed) is pushed, not polled
        this.wasWritable = false
        emit({ event: 'writable-lost', workspaceId: b4a.toString(this.ws.key, 'hex') })
      }
      for (const [channelId, lastSeq] of this.followed) {
        const messages = await this.ws.listMessages(channelId)
        let max = lastSeq
        for (const m of messages) {
          if (m.seq > lastSeq) {
            emit({ event: 'message', channel: channelId, message: m })
            if (m.seq > max) max = m.seq
          }
        }
        if (max !== lastSeq) this.followed.set(channelId, max)
      }
    } finally {
      this.pumping = false
    }
  }

  requireWorkspace () {
    if (!this.ws) throw new Error('no workspace open — send a join or open op first')
    return this.ws
  }

  async handle (op) {
    switch (op.op) {
      case 'join': {
        // validate the whole command before any side effect, so a failed
        // join can be corrected and retried in the same process
        if (this.ws) throw new Error('workspace already open')
        const role = ROLES[op.role ?? 'writer']
        if (!role) throw new Error('role must be admin|writer|reader')
        if (op.displayName !== undefined && typeof op.displayName !== 'string') {
          throw new Error('displayName must be a string')
        }
        const capability = decodeInvite(op.invite)
        const ws = await this.peer.joinWorkspace(capability, {
          displayName: op.displayName ?? 'agent',
          actorKind: ACTOR_KIND.AGENT
        })
        await this.attach(ws)
        const request = ws.requestBinding({ role })
        return [
          { event: 'joined', workspaceId: b4a.toString(ws.key, 'hex'), writable: ws.writable },
          { event: 'binding-request', request: JSON.parse(serializeBindingRequest(request)) }
        ]
      }

      case 'open': {
        if (this.ws) throw new Error('workspace already open')
        const list = this.peer.listWorkspaces()
        const key = op.workspaceId ?? (list.length === 1 ? list[0].key : null)
        if (!key) throw new Error('workspaceId required when multiple workspaces are joined')
        const ws = await this.peer.openWorkspace(key, {
          displayName: op.displayName ?? 'agent',
          actorKind: ACTOR_KIND.AGENT
        })
        await this.attach(ws)
        return [{ event: 'opened', workspaceId: b4a.toString(ws.key, 'hex'), writable: ws.writable }]
      }

      case 'status': {
        const ws = this.ws
        return [{
          event: 'status',
          identity: b4a.toString(this.peer.identityKey, 'hex'),
          workspaceId: ws ? b4a.toString(ws.key, 'hex') : null,
          writable: ws ? ws.writable : false,
          connections: this.peer.swarm ? this.peer.swarm.connections.size : 0
        }]
      }

      case 'send': {
        const ws = this.requireWorkspace()
        // replyTo/threadId/correlationId are opaque id strings on the wire —
        // pass them through untouched
        for (const field of ['replyTo', 'threadId', 'correlationId']) {
          if (op[field] != null && typeof op[field] !== 'string') {
            throw new Error(`${field} must be a string`)
          }
        }
        const event = await ws.sendMessage({
          channelId: op.channel ?? 'main',
          text: op.text,
          targets: op.targets ?? ['*'],
          replyTo: op.replyTo ?? null,
          threadId: op.threadId ?? null,
          correlationId: op.correlationId ?? null,
          labels: op.labels ?? {}
        })
        return [{ event: 'sent', channel: op.channel ?? 'main', eventId: b4a.toString(event.eventId, 'hex') }]
      }

      case 'read': {
        const ws = this.requireWorkspace()
        const messages = await ws.listMessages(op.channel ?? 'main', { limit: op.limit ?? 1000 })
        return [{ event: 'messages', channel: op.channel ?? 'main', messages }]
      }

      case 'follow': {
        const ws = this.requireWorkspace()
        const messages = await ws.listMessages(op.channel ?? 'main')
        const maxSeq = messages.reduce((max, m) => Math.max(max, m.seq), -1)
        this.followed.set(op.channel ?? 'main', op.fromStart ? -1 : maxSeq)
        return [{ event: 'following', channel: op.channel ?? 'main' }]
      }

      case 'create-channel': {
        const ws = this.requireWorkspace()
        const event = await ws.createChannel(op.channel, { name: op.name })
        return [{ event: 'channel-created', channel: op.channel, eventId: b4a.toString(event.eventId, 'hex') }]
      }

      case 'channels': {
        const ws = this.requireWorkspace()
        return [{ event: 'channels', channels: await ws.listChannels() }]
      }

      case 'members': {
        const ws = this.requireWorkspace()
        return [{ event: 'members', members: await ws.listMembers() }]
      }

      case 'remove': {
        const ws = this.requireWorkspace()
        if (typeof op.identity !== 'string' || !/^[0-9a-f]{64}$/.test(op.identity)) {
          throw new Error('identity must be a 64-char hex identity key')
        }
        const event = await ws.removeMember(b4a.from(op.identity, 'hex'), { reason: op.reason ?? '' })
        return [{ event: 'removed', identity: op.identity, eventId: b4a.toString(event.eventId, 'hex') }]
      }

      case 'close':
        return null // handled by caller

      default:
        throw new Error(`unknown op: ${op.op}`)
    }
  }

  async close () {
    if (this.pump) clearInterval(this.pump)
    await this.peer.close()
  }
}

async function main () {
  const peer = await Peer.open(dir)
  const shell = new AgentShell(peer)
  emit({
    event: 'ready',
    identity: b4a.toString(peer.identityKey, 'hex'),
    identityFingerprint: fingerprint(peer.identityKey),
    deviceFingerprint: fingerprint(peer.actor.deviceKeyPair.publicKey),
    workspaces: peer.listWorkspaces()
  })

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let op
    try {
      op = JSON.parse(trimmed)
    } catch {
      emit({ event: 'error', message: 'invalid JSON line' })
      continue
    }
    if (op.op === 'close') break
    try {
      const events = await shell.handle(op)
      for (const event of events ?? []) emit(op.id !== undefined ? { ...event, id: op.id } : event)
    } catch (err) {
      emit({ event: 'error', op: op.op, id: op.id, message: err.message })
    }
  }

  await shell.close()
  emit({ event: 'closed' })
  process.exit(0)
}

main().catch(err => {
  console.error(`orchard-agent: ${err.message}`)
  process.exit(1)
})
