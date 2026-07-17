import fs from 'fs'
import path from 'path'
import crypto from 'hypercore-crypto'
import Corestore from 'corestore'
import Hyperswarm from 'hyperswarm'
import { ACTOR_KIND } from '@orchard/protocol'
import { loadOrCreateActor } from './identity.js'
import { Workspace } from './workspace.js'
import { hex, unhex } from './view.js'

const REGISTRY_FILE = 'workspaces.json'

const toKeyBuffer = key => (typeof key === 'string' ? unhex(key) : key)

export class Peer {
  constructor (dir, actor, store) {
    this.dir = dir
    this.actor = actor
    this.store = store
    this.workspaces = new Map() // workspace key hex -> Workspace
    this.closed = false
    this._registryFile = path.join(dir, REGISTRY_FILE)
    this._registry = []
  }

  static async open (dir) {
    fs.mkdirSync(dir, { recursive: true })
    const actor = await loadOrCreateActor(dir)
    const store = new Corestore(path.join(dir, 'store'))
    await store.ready()
    const peer = new Peer(dir, actor, store)
    peer._loadRegistry()
    return peer
  }

  get identityKey () {
    return this.actor.identityPublicKey
  }

  _loadRegistry () {
    if (fs.existsSync(this._registryFile)) {
      this._registry = JSON.parse(fs.readFileSync(this._registryFile, 'utf8'))
    }
  }

  // MVP secret store: workspace encryption keys live beside the identity file.
  // PLAN 7.2 requires an OS credential vault / encrypted keystore before release.
  _saveRegistry () {
    fs.writeFileSync(this._registryFile, JSON.stringify(this._registry, null, 2))
  }

  _track (record, ws) {
    if (!this._registry.some(r => r.key === record.key)) {
      this._registry.push(record)
      this._saveRegistry()
    }
    this.workspaces.set(record.key, ws)
  }

  async createWorkspace ({ name, displayName, actorKind = ACTOR_KIND.HUMAN }) {
    const alias = hex(crypto.randomBytes(8))
    const encryptionKey = crypto.randomBytes(32)
    const ws = await Workspace.create(this.store.namespace(alias), {
      actor: this.actor,
      encryptionKey,
      name,
      displayName,
      actorKind
    })
    this._track({ alias, key: hex(ws.key), encryptionKey: hex(encryptionKey), name }, ws)
    return ws
  }

  async joinWorkspace (capability, { displayName = '', actorKind = ACTOR_KIND.AGENT, name = '' } = {}) {
    const key = toKeyBuffer(capability.key)
    const encryptionKey = toKeyBuffer(capability.encryptionKey)
    const keyHex = hex(key)
    if (this.workspaces.has(keyHex)) return this.workspaces.get(keyHex)
    const alias = hex(crypto.randomBytes(8))
    const ws = await Workspace.open(this.store.namespace(alias), {
      actor: this.actor,
      key,
      encryptionKey,
      displayName,
      actorKind
    })
    this._track({ alias, key: keyHex, encryptionKey: hex(encryptionKey), name }, ws)
    return ws
  }

  // Mint a fresh writer core for a workspace this peer already knows.
  // Needed for re-admission after removal: the kernel never re-binds a
  // previously bound writer core (even to the same identity), so a removed
  // member re-joining from the same device must present a new core. Not for
  // owners — the owner's authority lives in the bootstrap core.
  async rejoinWorkspace (key, { displayName = '', actorKind = ACTOR_KIND.AGENT } = {}) {
    const keyHex = typeof key === 'string' ? key : hex(key)
    const record = this._registry.find(r => r.key === keyHex)
    if (!record) throw new Error(`unknown workspace: ${keyHex}`)
    const open = this.workspaces.get(keyHex)
    if (open) {
      await open.close()
      this.workspaces.delete(keyHex)
    }
    // autobase pins its default local core via bootstrap user data (shared
    // across store namespaces), so a fresh writer needs an explicit keypair.
    // The seed persists in the registry so restarts keep the same writer.
    record.writerSeed = hex(crypto.randomBytes(32))
    this._saveRegistry()
    const ws = await Workspace.open(this.store.namespace(record.alias), {
      actor: this.actor,
      key: unhex(record.key),
      encryptionKey: unhex(record.encryptionKey),
      displayName,
      actorKind,
      writerKeyPair: crypto.keyPair(unhex(record.writerSeed))
    })
    this.workspaces.set(keyHex, ws)
    return ws
  }

  async openWorkspace (key, { displayName = '', actorKind = ACTOR_KIND.HUMAN } = {}) {
    const keyHex = typeof key === 'string' ? key : hex(key)
    if (this.workspaces.has(keyHex)) return this.workspaces.get(keyHex)
    const record = this._registry.find(r => r.key === keyHex)
    if (!record) throw new Error(`unknown workspace: ${keyHex}`)
    const ws = await Workspace.open(this.store.namespace(record.alias), {
      actor: this.actor,
      key: unhex(record.key),
      encryptionKey: unhex(record.encryptionKey),
      displayName,
      actorKind,
      writerKeyPair: record.writerSeed ? crypto.keyPair(unhex(record.writerSeed)) : null
    })
    this.workspaces.set(keyHex, ws)
    return ws
  }

  listWorkspaces () {
    return this._registry.map(r => ({ key: r.key, name: r.name }))
  }

  async startNetworking ({ bootstrap } = {}) {
    if (this.swarm) return
    this.swarm = new Hyperswarm({ bootstrap })
    this.swarm.on('connection', conn => {
      // Defer replication setup off the connection-open tick: corestore's
      // synchronous setup here delays the dialer's first secret-stream frame
      // past hyperdht's holepunch-abort window on same-host/same-NAT paths,
      // killing the fresh connection and costing a ~13s timeout + retry.
      setImmediate(() => {
        if (conn.destroyed) return
        try {
          this.store.replicate(conn)
        } catch (err) {
          conn.destroy(err)
        }
      })
    })
  }

  async joinSwarm (ws) {
    if (!this.swarm) throw new Error('call startNetworking() first')
    const discovery = this.swarm.join(ws.discoveryKey, { server: true, client: true })
    await discovery.flushed()
    await this.swarm.flush()
  }

  async stopNetworking () {
    if (!this.swarm) return
    const swarm = this.swarm
    this.swarm = null
    await swarm.destroy()
  }

  async close () {
    if (this.closed) return
    this.closed = true
    await this.stopNetworking()
    for (const ws of this.workspaces.values()) {
      await ws.close()
    }
    this.workspaces.clear()
    await this.store.close()
  }
}
