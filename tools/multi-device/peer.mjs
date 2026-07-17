// Orchard multi-device test tool: a minimal owner/reader peer.
//
// Exercises the core cross-device promise — two (or more) machines discovering
// each other and replicating an encrypted workspace — without the interactive
// admission flow, so it scripts cleanly. The invite carries the READ capability,
// which is all a reader needs to sync existing messages.
//
// Roles:
//   owner   Create a workspace, post a message, serve it, print an INVITE.
//   reader  Join with that invite, sync, and report how long the first message
//           took to arrive (the number that matters for the fix in this repo).
//
// Usage:
//   node tools/multi-device/peer.mjs owner  --dir <dir> --bootstrap <list|public> \
//        [--message "text"] [--channel main] [--name lab]
//   node tools/multi-device/peer.mjs reader --dir <dir> --bootstrap <list|public> \
//        --invite <code> [--channel main] [--timeout 60000] [--watch]
//
//   --bootstrap  Comma-separated host:port list from bootstrap-cluster.mjs, OR
//                the literal "public" to use the public Hyperswarm DHT (needs
//                internet; the simplest option for devices on different networks).
//   --watch      reader only: after the first sync, keep following the channel
//                and print new messages until Ctrl-C.
//
// Exit codes: reader exits 0 on sync, 1 on timeout. owner runs until Ctrl-C.
import { Peer, encodeInvite, decodeInvite, parseBootstrap, ACTOR_KIND } from '@orchard/peer-core'

function parseArgs (argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) flags[a.slice(2)] = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true
    else positional.push(a)
  }
  return { role: positional[0], flags }
}

const { role, flags } = parseArgs(process.argv.slice(2))
const t0 = Date.now()
const log = (...a) => console.error(`[${role} +${Date.now() - t0}ms]`, ...a)

function fail (msg) { console.error(`[peer] ${msg}`); process.exit(2) }

if (role !== 'owner' && role !== 'reader') fail('first argument must be "owner" or "reader"')
if (!flags.dir || flags.dir === true) fail('--dir <path> is required')
if (!flags.bootstrap || flags.bootstrap === true) fail('--bootstrap <host:port,...|public> is required')
if (role === 'reader' && (!flags.invite || flags.invite === true)) fail('reader requires --invite <code>')

// "public" => undefined => Hyperswarm uses the public DHT. Otherwise a bootstrap list.
let bootstrap
try {
  bootstrap = parseBootstrap(String(flags.bootstrap))
} catch (err) {
  fail(err.message)
}
const channel = typeof flags.channel === 'string' ? flags.channel : 'main'

function wireConnectionLog (peer) {
  peer.swarm.on('connection', conn => {
    const rs = conn.rawStream
    const remote = rs ? `${rs.remoteHost}:${rs.remotePort}` : '?'
    const key = conn.remotePublicKey ? Buffer.from(conn.remotePublicKey).toString('hex').slice(0, 8) : '????????'
    log(`connected peer=${key} remote=${remote} total=${peer.swarm.connections.size}`)
    conn.on('close', () => log(`disconnected peer=${key} total=${peer.swarm ? peer.swarm.connections.size : 0}`))
    conn.on('error', err => log(`connection error peer=${key}: ${err.message}`))
  })
}

const peer = await Peer.open(String(flags.dir))

if (role === 'owner') {
  const ws = await peer.createWorkspace({
    name: typeof flags.name === 'string' ? flags.name : 'multi-device-test',
    displayName: 'owner',
    actorKind: ACTOR_KIND.HUMAN
  })
  const message = typeof flags.message === 'string' ? flags.message : 'first light'
  await ws.sendMessage({ channelId: channel, text: message })
  log(`workspace ready — channel #${channel}, 1 message posted`)
  await peer.startNetworking({ bootstrap })
  wireConnectionLog(peer)
  await peer.joinSwarm(ws)
  log(`serving over ${bootstrap ? bootstrap.length + '-node private DHT' : 'the public DHT'}`)
  console.log(`INVITE ${encodeInvite(ws.capability)}`)
  console.error('[owner] share that invite with each reader device. Ctrl-C to stop.')
  const timer = setInterval(() => log(`serving — peers=${peer.swarm.connections.size}`), 5000)
  timer.unref?.()
  const stop = async () => { clearInterval(timer); await peer.close(); process.exit(0) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
} else {
  const timeout = Number(flags.timeout) || 60000
  const ws = await peer.joinWorkspace(decodeInvite(String(flags.invite)), {
    displayName: 'reader',
    actorKind: ACTOR_KIND.AGENT
  })
  log(`joined workspace — watching #${channel}`)
  await peer.startNetworking({ bootstrap })
  wireConnectionLog(peer)
  await peer.joinSwarm(ws)
  log(`syncing over ${bootstrap ? bootstrap.length + '-node private DHT' : 'the public DHT'}`)

  let synced = false
  let seen = 0
  while (true) {
    await ws.update()
    const messages = await ws.listMessages(channel)
    if (!synced && messages.length > 0) {
      synced = true
      const elapsed = Date.now() - t0
      log(`SYNCED in ${elapsed}ms — ${messages.length} message(s); first: ${JSON.stringify(messages[0].text ?? messages[0])}`)
      console.log(`SYNCED ${elapsed}`)
      if (!flags.watch) break
    }
    if (synced && flags.watch && messages.length > seen) {
      for (const m of messages.slice(seen)) console.error(`[reader] #${channel} ${JSON.stringify(m.text ?? m)}`)
    }
    seen = messages.length
    if (!synced && Date.now() - t0 > timeout) {
      log(`TIMEOUT after ${timeout}ms — peers=${peer.swarm.connections.size}. If this is a private DHT, is bootstrap-cluster.mjs running with >=4 nodes and reachable?`)
      console.log('SYNC-TIMEOUT')
      await peer.close()
      process.exit(1)
    }
    await new Promise(r => setTimeout(r, 250))
  }
  await peer.close()
  process.exit(0)
}
