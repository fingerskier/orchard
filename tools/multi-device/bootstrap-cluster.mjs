// Orchard multi-device test tool: private DHT bootstrap cluster.
//
// Run this on ONE device to give a private (offline / LAN) network enough
// bootstrap nodes for peers to actually connect across machines.
//
// Why a CLUSTER and not one node: hyperdht classifies a peer's NAT/firewall by
// pinging several DISTINCT bootstrap nodes (lib/nat.js needs ~4 samples, and
// stays FIREWALL.UNKNOWN until it has >=3). A single bootstrap node can never
// satisfy that, so cross-machine peers fall back to a holepunch that half-opens
// and dies on a ~13s timeout, retrying forever without ever syncing. Four nodes
// on one host is enough: they all observe each peer at the same address, so the
// analysis resolves to FIREWALL.CONSISTENT and connections form cleanly.
//
// The nodes form a SINGLE DHT (nodes 1..n bootstrap off node 0), so a workspace
// announced through any node is discoverable through any other.
//
// Usage:
//   node tools/multi-device/bootstrap-cluster.mjs [--host <ip>] [--ports a,b,c,d]
//
//   --host   Address other devices will use to reach this machine (its LAN IP,
//            e.g. 192.168.1.70). Auto-detected if omitted, but on a machine with
//            several interfaces (VPN/Docker/etc.) you should pass it explicitly.
//   --ports  Comma-separated UDP ports for the nodes (default 49737..49740).
//
// Peers then pass the printed BOOTSTRAP list to their own --bootstrap flag.
import os from 'node:os'
import DHT from 'hyperdht'

function parseArgs (argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) args[a.slice(2)] = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true
  }
  return args
}

function detectHost () {
  // Prefer a private LAN IPv4 (192.168/10/172.16-31) over other interfaces.
  const candidates = []
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue
      const priv = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)
      candidates.push({ address: a.address, priv })
    }
  }
  candidates.sort((x, y) => Number(y.priv) - Number(x.priv))
  return candidates.length ? candidates[0].address : '0.0.0.0'
}

const args = parseArgs(process.argv.slice(2))
const host = typeof args.host === 'string' ? args.host : detectHost()
const ports = (typeof args.ports === 'string' ? args.ports : '49737,49738,49739,49740')
  .split(',').map(s => Number(s.trim())).filter(Boolean)

if (typeof args.host !== 'string') {
  console.error(`[bootstrap] no --host given; auto-detected ${host}. Pass --host <ip> if peers on other devices cannot reach that address.`)
}
if (ports.length < 3) {
  console.error('[bootstrap] refusing to start: need at least 3 ports so NAT analysis can classify peers (4 recommended).')
  process.exit(1)
}

const nodes = []
for (let i = 0; i < ports.length; i++) {
  const opts = i === 0 ? {} : { bootstrap: [`${host}:${ports[0]}`] }
  const node = DHT.bootstrapper(ports[i], host, opts)
  await node.ready()
  nodes.push(node)
  const key = Buffer.from(node.defaultKeyPair.publicKey).toString('hex').slice(0, 8)
  console.log(`[bootstrap] node[${i}] listening ${host}:${ports[i]} key=${key}`)
}

const list = ports.map(p => `${host}:${p}`).join(',')
console.log(`[bootstrap] READY — ${nodes.length} nodes forming one DHT`)
console.log(`[bootstrap] BOOTSTRAP=${list}`)
console.log('[bootstrap] pass that value to each peer:  --bootstrap ' + list)
console.log('[bootstrap] Ctrl-C to stop.')

function shutdown () {
  console.error('\n[bootstrap] shutting down')
  for (const n of nodes) { try { n.destroy() } catch {} }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
