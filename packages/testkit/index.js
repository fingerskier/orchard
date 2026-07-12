import fs from 'fs'
import os from 'os'
import path from 'path'
import b4a from 'b4a'
import { Peer } from '@orchard/peer-core'

export function tmpDir (t, prefix = 'orchard-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.teardown(() => {
    // corestore file handles can linger briefly on Windows; leaked tmp dirs are acceptable
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  return dir
}

export async function createPeer (t, opts = {}) {
  const dir = opts.dir ?? tmpDir(t)
  const peer = await Peer.open(dir)
  t.teardown(() => peer.close())
  return peer
}

export function replicate (t, peerA, peerB) {
  const s1 = peerA.store.replicate(true)
  const s2 = peerB.store.replicate(false)
  s1.pipe(s2).pipe(s1)
  s1.on('error', () => {})
  s2.on('error', () => {})
  const stop = () => {
    s1.destroy()
    s2.destroy()
  }
  t.teardown(stop)
  return stop
}

export async function until (fn, { timeout = 15000, interval = 50, message = 'condition' } = {}) {
  const start = Date.now()
  while (true) {
    if (await fn()) return
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${message}`)
    await new Promise(resolve => setTimeout(resolve, interval))
  }
}

export async function converged (wsA, wsB) {
  await wsA.update()
  await wsB.update()
  const hashA = await wsA.base.hash()
  const hashB = await wsB.base.hash()
  return b4a.equals(hashA, hashB)
}

export async function sync (wsA, wsB, opts = {}) {
  await until(() => converged(wsA, wsB), { message: 'workspaces to converge', ...opts })
}
