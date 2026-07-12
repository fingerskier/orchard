import test from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import createTestnet from 'hyperdht/testnet.js'

const CHILD = fileURLToPath(new URL('./fixtures/replication-child.mjs', import.meta.url))

function tmpDir (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchard-xproc-'))
  t.teardown(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

function spawnChild (t, args) {
  const proc = spawn(process.execPath, [CHILD, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  const lines = []
  const waiters = []
  let buffer = ''
  proc.stdout.on('data', chunk => {
    buffer += chunk.toString()
    let idx
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      if (process.env.ORCHARD_TRACE) console.error(`[child] ${line}`)
      lines.push(line)
      for (const waiter of [...waiters]) {
        if (line.startsWith(waiter.prefix)) {
          waiters.splice(waiters.indexOf(waiter), 1)
          waiter.resolve(line)
        }
      }
    }
  })
  let stderr = ''
  proc.stderr.on('data', chunk => {
    stderr += chunk.toString()
    if (process.env.ORCHARD_TRACE) process.stderr.write(chunk)
  })
  const exited = new Promise(resolve => proc.once('exit', resolve))
  t.teardown(async () => {
    if (proc.exitCode === null) {
      proc.kill()
      await exited
    }
    if (stderr) t.comment(`child stderr:\n${stderr.trimEnd()}`)
  })
  return {
    proc,
    waitFor: (prefix, { timeout = 60000 } = {}) => {
      const hit = lines.find(line => line.startsWith(prefix))
      if (hit) return Promise.resolve(hit)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${prefix}`)), timeout)
        waiters.push({ prefix, resolve: line => { clearTimeout(timer); resolve(line) } })
      })
    }
  }
}

// Regression: hyperdht's same-host LAN shortcut loses to its holepunch abort when
// the dialer's connection-open tick is stalled (e.g. by synchronous corestore
// replicate setup), killing the first connection and costing a ~13s UDX timeout
// plus a swarm retry before anything syncs. Two real processes are required to
// expose it; a shared event loop serializes the race away.
test('cross-process: reader syncs first message without losing the initial connection', { timeout: 120000 }, async t => {
  const net = await createTestnet(3)
  t.teardown(() => net.destroy())
  const bootstrap = net.bootstrap.map(n => `${n.host}:${n.port}`).join(',')

  const owner = spawnChild(t, ['owner', tmpDir(t), bootstrap])
  const inviteLine = await owner.waitFor('INVITE ')
  const invite = inviteLine.slice('INVITE '.length)

  const reader = spawnChild(t, ['reader', tmpDir(t), bootstrap, invite])
  const syncedLine = await reader.waitFor('SYNCED ')
  const elapsed = Number(syncedLine.slice('SYNCED '.length))

  // First connection surviving => sync in ~1-3s. Losing it => >=15s (13s UDX
  // keepalive timeout + swarm retry). 8s splits the two modes with margin.
  t.ok(elapsed < 8000, `reader first sync took ${elapsed}ms (>=15000ms means the initial connection died)`)
})
