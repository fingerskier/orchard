import test from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import createTestnet from 'hyperdht/testnet.js'

const CLI = fileURLToPath(new URL('../bin.mjs', import.meta.url))
const AGENT = fileURLToPath(new URL('../../agent/bin.mjs', import.meta.url))

function tmpDir (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchard-e2e-'))
  t.teardown(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

function runCli (args, { timeout = 90000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, ...args], { timeout }, (err, stdout, stderr) => {
      if (err) reject(new Error(`cli ${args[0]} failed: ${err.message}\n${stderr}`))
      else resolve({ stdout, stderr })
    })
  })
}

function lastJsonLine (stdout) {
  const lines = stdout.split(/\r?\n/).filter(l => l.trim())
  return JSON.parse(lines[lines.length - 1])
}

function jsonLines (stdout) {
  return stdout.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l))
}

function spawnAgent (t, args) {
  const proc = spawn(process.execPath, [AGENT, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
  const events = []
  const waiters = []
  let buffer = ''
  proc.stdout.on('data', chunk => {
    buffer += chunk.toString()
    let idx
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      const event = JSON.parse(line)
      events.push(event)
      for (const waiter of [...waiters]) {
        if (waiter.pred(event)) {
          waiters.splice(waiters.indexOf(waiter), 1)
          waiter.resolve(event)
        }
      }
    }
  })
  let stderr = ''
  proc.stderr.on('data', chunk => { stderr += chunk.toString() })
  const exited = new Promise(resolve => proc.once('exit', resolve))
  t.teardown(async () => {
    if (proc.exitCode === null) {
      proc.kill()
      await exited
    }
    if (stderr) t.comment(`agent stderr:\n${stderr.trimEnd()}`)
  })
  return {
    proc,
    exited,
    send: op => proc.stdin.write(JSON.stringify(op) + '\n'),
    waitFor: (pred, { timeout = 60000, name = 'agent event' } = {}) => {
      const hit = events.find(pred)
      if (hit) return Promise.resolve(hit)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${name}`)), timeout)
        waiters.push({ pred, resolve: event => { clearTimeout(timer); resolve(event) } })
      })
    }
  }
}

test('e2e: human and agent authenticate and message a channel across processes', { timeout: 240000 }, async t => {
  const net = await createTestnet(3)
  t.teardown(() => net.destroy())
  const bootstrap = net.bootstrap.map(n => `${n.host}:${n.port}`).join(',')

  const humanDir = tmpDir(t)
  const agentDir = tmpDir(t)

  // human creates the workspace (offline, local op)
  const init = lastJsonLine((await runCli([
    'init', '--dir', humanDir, '--workspace-name', 'orchard-lab',
    '--display', 'Matt', '--json'
  ])).stdout)
  t.ok(init.workspaceId)
  t.ok(init.invite.startsWith('orchard:'))

  // agent daemon boots with its own identity and joins via the invite
  const agent = spawnAgent(t, ['--dir', agentDir, '--bootstrap', bootstrap])
  const ready = await agent.waitFor(e => e.event === 'ready', { name: 'agent ready' })
  t.ok(ready.identity)

  agent.send({ op: 'join', invite: init.invite, displayName: 'build-agent', role: 'writer', id: 'j1' })
  const joined = await agent.waitFor(e => e.event === 'joined', { name: 'agent joined' })
  t.is(joined.workspaceId, init.workspaceId)
  t.absent(joined.writable) // not admitted yet
  const bindingRequest = (await agent.waitFor(e => e.event === 'binding-request', { name: 'binding request' })).request
  t.is(bindingRequest.identityKey, ready.identity)

  // human verifies fingerprints out-of-band, then admits; the admit window syncs the swarm
  const admit = lastJsonLine((await runCli([
    'admit', '--dir', humanDir, '--request', JSON.stringify(bindingRequest),
    '--yes', '--bootstrap', bootstrap, '--linger', '15', '--json'
  ])).stdout)
  t.is(admit.admitted, ready.identity)

  await agent.waitFor(e => e.event === 'writable', { name: 'agent writable', timeout: 90000 })

  // agent posts to main while the human peer is offline
  agent.send({ op: 'follow', channel: 'main', id: 'f1' })
  await agent.waitFor(e => e.event === 'following')
  agent.send({ op: 'send', channel: 'main', text: 'hello from orchard agent', correlationId: 'job-42', id: 's1' })
  const sent = await agent.waitFor(e => e.event === 'sent', { name: 'agent sent' })
  t.ok(sent.eventId)

  // human comes online, pulls the agent's message, sees authenticated authorship
  const read = jsonLines((await runCli([
    'read', '--dir', humanDir, '--channel', 'main',
    '--bootstrap', bootstrap, '--linger', '15', '--json'
  ])).stdout)
  t.is(read.length, 1)
  t.is(read[0].text, 'hello from orchard agent')
  t.is(read[0].author, ready.identity)
  t.is(read[0].authorDisplayName, 'build-agent')
  t.is(read[0].correlationId, 'job-42') // id strings survive the JSONL adapter

  // human replies, targeted at the agent; agent sees it arrive via follow
  await runCli([
    'send', '--dir', humanDir, '--channel', 'main', '--text', 'ack from human',
    '--to', ready.identity, '--bootstrap', bootstrap, '--linger', '15', '--json'
  ])
  const incoming = await agent.waitFor(
    e => e.event === 'message' && e.message.text === 'ack from human',
    { name: 'targeted reply at agent', timeout: 90000 }
  )
  t.alike(incoming.message.targets, [ready.identity])

  // agent's own read agrees
  agent.send({ op: 'read', channel: 'main', id: 'r1' })
  const messages = (await agent.waitFor(e => e.event === 'messages' && e.id === 'r1')).messages
  t.is(messages.length, 2)
  t.is(messages[0].text, 'hello from orchard agent')
  t.is(messages[1].text, 'ack from human')

  agent.send({ op: 'close' })
  t.is(await agent.exited, 0)
})
