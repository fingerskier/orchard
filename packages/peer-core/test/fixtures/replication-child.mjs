// Fixture for swarm-cross-process.test.js: one real OS process per peer, so
// event-loop timing on the connection-open tick matches production (in-process
// tests share a loop and mask the hyperdht LAN-shortcut vs holepunch-abort race).
// Usage:
//   node replication-child.mjs owner  <dir> <bootstrap>
//   node replication-child.mjs reader <dir> <bootstrap> <invite>
import { Peer, encodeInvite, decodeInvite, ACTOR_KIND } from '@orchard/peer-core'

const [, , role, dir, bootstrap, invite] = process.argv

try {
  const peer = await Peer.open(dir)
  if (role === 'owner') {
    const ws = await peer.createWorkspace({
      name: 'xproc-lab',
      displayName: 'owner',
      actorKind: ACTOR_KIND.HUMAN
    })
    await ws.sendMessage({ channelId: 'main', text: 'first light' })
    await peer.startNetworking({ bootstrap: bootstrap.split(',') })
    await peer.joinSwarm(ws)
    console.log(`INVITE ${encodeInvite(ws.capability)}`)
    setTimeout(() => process.exit(0), 90000) // orphan guard; parent kills sooner
  } else if (role === 'reader') {
    const ws = await peer.joinWorkspace(decodeInvite(invite), {
      displayName: 'reader',
      actorKind: ACTOR_KIND.AGENT
    })
    const start = Date.now()
    const step = msg => { if (process.env.ORCHARD_TRACE) console.error(`[reader +${Date.now() - start}ms] ${msg}`) }
    step('joined workspace')
    await peer.startNetworking({ bootstrap: bootstrap.split(',') })
    step('networking started')
    if (process.env.ORCHARD_TRACE) {
      peer.swarm.on('connection', conn => {
        console.error(`[reader +${Date.now() - start}ms] conn open`)
        conn.on('close', () => console.error(`[reader +${Date.now() - start}ms] conn close`))
        conn.on('error', err => console.error(`[reader +${Date.now() - start}ms] conn error ${err.message}`))
      })
    }
    await peer.joinSwarm(ws)
    step('swarm joined')
    while (true) {
      await ws.update()
      const messages = await ws.listMessages('main')
      step(`poll: ${messages.length} messages`)
      if (messages.length > 0) {
        console.log(`SYNCED ${Date.now() - start}`)
        break
      }
      if (Date.now() - start > 60000) {
        console.log('SYNC-TIMEOUT')
        process.exit(1)
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    await peer.close()
    process.exit(0)
  } else {
    throw new Error(`unknown role: ${role}`)
  }
} catch (err) {
  console.log(`CHILD-ERR ${err.message}`)
  process.exit(1)
}
