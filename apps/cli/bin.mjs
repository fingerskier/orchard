#!/usr/bin/env node
import fs from 'node:fs'
import process from 'node:process'
import { parseArgs } from 'node:util'
import b4a from 'b4a'
import {
  Peer,
  ROLE,
  ACTOR_KIND,
  fingerprint,
  encodeInvite,
  decodeInvite,
  serializeBindingRequest,
  parseBindingRequest,
  parseBootstrap
} from '@orchard/peer-core'

const KINDS = { human: ACTOR_KIND.HUMAN, agent: ACTOR_KIND.AGENT, service: ACTOR_KIND.SERVICE }
const ROLES = { admin: ROLE.ADMIN, writer: ROLE.WRITER, reader: ROLE.READER }
const ROLE_NAMES = { [ROLE.OWNER]: 'owner', [ROLE.ADMIN]: 'admin', [ROLE.WRITER]: 'writer', [ROLE.READER]: 'reader' }
const KIND_NAMES = { [ACTOR_KIND.HUMAN]: 'human', [ACTOR_KIND.AGENT]: 'agent', [ACTOR_KIND.SERVICE]: 'service' }

const USAGE = `orchard <command> [options]

commands
  init            create a workspace        --dir --workspace-name --display [--kind]
  whoami          show this peer identity   --dir
  workspaces      list joined workspaces    --dir
  invite          print invite code         --dir [--workspace]
  join            join via invite           --dir --invite --display [--kind --role]
  admit           admit a binding request   --dir --request|--request-file --yes [--workspace]
  members         list members              --dir [--workspace]
  channels        list channels             --dir [--workspace]
  create-channel  create a channel          --dir --channel [--name]
  send            send a message            --dir --channel --text [--to ... --label k=v]
  read            read a channel            --dir --channel [--limit]
  remove          remove a member           --dir --identity <hex> [--reason] --yes
  serve           stay online               --dir [--workspace]

one process per profile: a running 'serve' locks --dir; stop it before
running other commands on the same directory.

common options
  --dir <path>         peer storage dir (or ORCHARD_DIR)
  --workspace <hex>    workspace key; defaults to the only joined workspace
  --bootstrap <list>   host:port,... DHT override, or 'public' (the default)
  --offline            skip networking for this command
  --linger <seconds>   how long to stay online to sync (default 5)
  --json               machine-readable output
`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: 'string' },
    workspace: { type: 'string' },
    'workspace-name': { type: 'string' },
    display: { type: 'string' },
    kind: { type: 'string', default: 'human' },
    role: { type: 'string', default: 'writer' },
    invite: { type: 'string' },
    request: { type: 'string' },
    'request-file': { type: 'string' },
    identity: { type: 'string' },
    reason: { type: 'string' },
    channel: { type: 'string' },
    name: { type: 'string' },
    text: { type: 'string' },
    to: { type: 'string', multiple: true },
    label: { type: 'string', multiple: true },
    limit: { type: 'string' },
    bootstrap: { type: 'string' },
    linger: { type: 'string' },
    offline: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false }
  }
})

const command = positionals[0]

function die (message) {
  console.error(`orchard: ${message}`)
  process.exit(1)
}

function out (data, human) {
  console.log(values.json ? JSON.stringify(data) : human ?? JSON.stringify(data))
}

function requireOption (name) {
  const key = name.replace(/^--/, '')
  if (values[key] === undefined) die(`${name} is required for '${command}'`)
  return values[key]
}

function storageDir () {
  const dir = values.dir ?? process.env.ORCHARD_DIR
  if (!dir) die('--dir (or ORCHARD_DIR) is required')
  return dir
}

function lingerMs () {
  const seconds = values.linger !== undefined ? Number(values.linger) : 5
  if (!Number.isFinite(seconds) || seconds < 0) die('--linger must be a non-negative number')
  return seconds * 1000
}

function parseLabels () {
  const labels = {}
  for (const pair of values.label ?? []) {
    const idx = pair.indexOf('=')
    if (idx < 1) die(`--label expects k=v, got: ${pair}`)
    labels[pair.slice(0, idx)] = pair.slice(idx + 1)
  }
  return labels
}

function kindOf (name) {
  const kind = KINDS[name]
  if (!kind) die(`--kind must be one of: ${Object.keys(KINDS).join(', ')}`)
  return kind
}

function roleOf (name) {
  const role = ROLES[name]
  if (!role) die(`--role must be one of: ${Object.keys(ROLES).join(', ')}`)
  return role
}

async function resolveWorkspace (peer, profile = {}) {
  const list = peer.listWorkspaces()
  if (list.length === 0) die('no workspaces joined yet — run init or join first')
  let key = values.workspace
  if (!key) {
    if (list.length > 1) die('multiple workspaces — pass --workspace <hex>')
    key = list[0].key
  }
  return peer.openWorkspace(key, profile)
}

async function goOnline (peer, ws) {
  if (values.offline) return false
  await peer.startNetworking({ bootstrap: parseBootstrap(values.bootstrap) })
  console.error(`orchard: swarm key ${b4a.toString(peer.swarm.keyPair.publicKey, 'hex').slice(0, 8)}`)
  peer.swarm.on('connection', conn => {
    console.error(`orchard: peer connected ${b4a.toString(conn.remotePublicKey, 'hex').slice(0, 8)}`)
    conn.on('close', () => {
      console.error(`orchard: peer disconnected ${b4a.toString(conn.remotePublicKey, 'hex').slice(0, 8)}`)
    })
  })
  await peer.joinSwarm(ws)
  return true
}

// keep the update pump running while the swarm exchanges cores
async function settle (ws, ms = lingerMs()) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    await ws.update()
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  await ws.update()
}

// untrusted text goes through here before reaching the terminal: strip
// escape/control characters (keeping newline and tab) so a hostile message
// can't inject terminal control sequences
function sanitize (s) {
  return String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/g, '\uFFFD')
}

function formatMessage (m) {
  const when = new Date(m.createdAtMs).toISOString()
  const who = `${sanitize(m.authorDisplayName || 'unknown')} (${fingerprint(b4a.from(m.author, 'hex'))}, ${KIND_NAMES[m.actorKind] ?? m.actorKind})`
  const to = m.targets.includes('*') ? '' : ` -> [${m.targets.map(sanitize).join(', ')}]`
  return `[${m.channelId}] ${when} ${who}${to}: ${sanitize(m.text)}`
}

async function main () {
  if (!command || values.help) {
    console.log(USAGE)
    process.exit(command ? 0 : 1)
  }

  let peer
  try {
    peer = await Peer.open(storageDir())
  } catch (err) {
    if (/locked/i.test(err.message)) {
      die(`another orchard process is using this profile directory (one process per --dir) — stop it (e.g. a running 'serve') and retry`)
    }
    throw err
  }
  let exitCode = 0
  try {
    switch (command) {
      case 'init': {
        const name = requireOption('--workspace-name')
        const display = requireOption('--display')
        const ws = await peer.createWorkspace({ name, displayName: display, actorKind: kindOf(values.kind) })
        const workspaceId = b4a.toString(ws.key, 'hex')
        const invite = encodeInvite(ws.capability)
        out({ workspaceId, invite },
          `workspace ${name} created\nworkspace id: ${workspaceId}\ninvite (grants read access — share over a secure channel only):\n${invite}`)
        break
      }

      case 'whoami': {
        out({
          identity: b4a.toString(peer.identityKey, 'hex'),
          identityFingerprint: fingerprint(peer.identityKey),
          deviceFingerprint: fingerprint(peer.actor.deviceKeyPair.publicKey),
          dir: peer.dir
        }, `identity: ${b4a.toString(peer.identityKey, 'hex')}\nidentity fingerprint: ${fingerprint(peer.identityKey)}\ndevice fingerprint: ${fingerprint(peer.actor.deviceKeyPair.publicKey)}`)
        break
      }

      case 'workspaces': {
        const list = peer.listWorkspaces()
        out(list, list.map(w => `${w.key}  ${w.name || '(unnamed)'}`).join('\n') || '(none)')
        break
      }

      case 'invite': {
        const ws = await resolveWorkspace(peer)
        out({ invite: encodeInvite(ws.capability) }, encodeInvite(ws.capability))
        break
      }

      case 'join': {
        const invite = decodeInvite(requireOption('--invite'))
        const display = requireOption('--display')
        const ws = await peer.joinWorkspace(invite, { displayName: display, actorKind: kindOf(values.kind) })
        if (await goOnline(peer, ws)) await settle(ws)
        const request = ws.requestBinding({ role: roleOf(values.role) })
        const wire = serializeBindingRequest(request)
        console.error(`joined workspace ${b4a.toString(ws.key, 'hex')}`)
        console.error(`your identity fingerprint: ${fingerprint(peer.identityKey)}`)
        console.error(`your device fingerprint:   ${fingerprint(peer.actor.deviceKeyPair.publicKey)}`)
        console.error('hand the binding request below to a workspace admin (out-of-band):')
        console.log(values.json ? wire : wire)
        break
      }

      case 'admit': {
        let raw = values.request
        if (!raw && values['request-file']) raw = fs.readFileSync(values['request-file'], 'utf8')
        if (!raw) die('--request or --request-file is required')
        const request = parseBindingRequest(raw)
        const { binding } = request
        const ageMin = Math.round((Date.now() - binding.issuedAtMs) / 60000)
        console.error('binding request:')
        console.error(`  display name:         ${sanitize(binding.displayName)}`)
        console.error(`  kind / role:          ${KIND_NAMES[binding.actorKind]} / ${ROLE_NAMES[binding.role]}`)
        console.error(`  identity fingerprint: ${fingerprint(binding.identityKey)}`)
        console.error(`  device fingerprint:   ${fingerprint(binding.deviceKey)}`)
        console.error(`  issued:               ${new Date(binding.issuedAtMs).toISOString()} (${ageMin} min ago)`)
        if (ageMin > 60 * 24) console.error('  warning: request is over a day old — confirm it is still intended')
        if (!values.yes) {
          die('verify the fingerprints with the candidate out-of-band, then re-run with --yes')
        }
        const ws = await resolveWorkspace(peer)
        const online = await goOnline(peer, ws)
        const event = await ws.addMember(request)
        if (online) await settle(ws)
        // 'appended' is not 'admitted': confirm the deterministic kernel
        // actually materialized the membership before reporting success
        const member = await ws.getMember(binding.identityKey)
        const applied = Boolean(member && member.active &&
          member.writer === b4a.toString(binding.writerKey, 'hex'))
        if (!applied) {
          throw new Error('admission was appended but did not materialize — the kernel rejected it (insufficient role?) or the view has not caught up')
        }
        out({ admitted: b4a.toString(binding.identityKey, 'hex'), eventId: b4a.toString(event.eventId, 'hex') },
          `admitted ${sanitize(binding.displayName)} (${fingerprint(binding.identityKey)}) as ${ROLE_NAMES[binding.role]}`)
        break
      }

      case 'members': {
        const ws = await resolveWorkspace(peer)
        if (await goOnline(peer, ws)) await settle(ws)
        const members = await ws.listMembers()
        out(members, members.map(m =>
          `${m.active ? 'active ' : 'removed'} ${ROLE_NAMES[m.role].padEnd(6)} ${KIND_NAMES[m.actorKind].padEnd(7)} ${m.identity}  ${sanitize(m.displayName)}`
        ).join('\n') || '(none)')
        break
      }

      case 'channels': {
        const ws = await resolveWorkspace(peer)
        if (await goOnline(peer, ws)) await settle(ws)
        const channels = await ws.listChannels()
        out(channels, channels.map(c => `#${c.channelId}  ${sanitize(c.name)}`).join('\n') || '(none)')
        break
      }

      case 'create-channel': {
        const channelId = requireOption('--channel')
        const ws = await resolveWorkspace(peer)
        const online = await goOnline(peer, ws)
        const event = await ws.createChannel(channelId, { name: values.name })
        if (online) await settle(ws)
        out({ channelId, eventId: b4a.toString(event.eventId, 'hex') }, `created #${channelId}`)
        break
      }

      case 'send': {
        const channelId = requireOption('--channel')
        const text = requireOption('--text')
        const ws = await resolveWorkspace(peer)
        const online = await goOnline(peer, ws)
        if (online) await settle(ws, Math.min(2000, lingerMs())) // pull channel state first
        const event = await ws.sendMessage({
          channelId,
          text,
          targets: values.to?.length ? values.to : ['*'],
          labels: parseLabels()
        })
        if (online) await settle(ws)
        out({ eventId: b4a.toString(event.eventId, 'hex'), channelId },
          `sent to #${channelId} (${b4a.toString(event.eventId, 'hex')})`)
        break
      }

      case 'read': {
        const channelId = requireOption('--channel')
        const ws = await resolveWorkspace(peer)
        if (await goOnline(peer, ws)) await settle(ws)
        const limit = values.limit ? Number(values.limit) : 1000
        const messages = await ws.listMessages(channelId, { limit })
        if (values.json) for (const m of messages) console.log(JSON.stringify(m))
        else console.log(messages.map(formatMessage).join('\n') || '(no messages)')
        break
      }

      case 'remove': {
        const identityHex = requireOption('--identity')
        if (!/^[0-9a-f]{64}$/.test(identityHex)) die('--identity must be a 64-char hex identity key')
        const ws = await resolveWorkspace(peer)
        const target = await ws.getMember(identityHex)
        if (!target) die('unknown member — check members for identity keys')
        console.error('removing member:')
        console.error(`  display name:         ${sanitize(target.displayName)}`)
        console.error(`  kind / role:          ${KIND_NAMES[target.actorKind]} / ${ROLE_NAMES[target.role]}`)
        console.error(`  identity fingerprint: ${fingerprint(b4a.from(target.identity, 'hex'))}`)
        console.error('  note: removal revokes future writes only — the member keeps read access (ADR 0001)')
        if (!values.yes) die('re-run with --yes to confirm')
        const online = await goOnline(peer, ws)
        const event = await ws.removeMember(b4a.from(identityHex, 'hex'), { reason: values.reason ?? '' })
        if (online) await settle(ws)
        const after = await ws.getMember(identityHex)
        if (!after || after.active) {
          throw new Error('removal was appended but did not materialize — the kernel rejected it (insufficient role?) or the view has not caught up')
        }
        out({ removed: identityHex, eventId: b4a.toString(event.eventId, 'hex') },
          `removed ${sanitize(target.displayName)} (${fingerprint(b4a.from(identityHex, 'hex'))}) — future writes revoked; read access is retained until workspace rotation`)
        break
      }

      case 'serve': {
        const ws = await resolveWorkspace(peer)
        if (values.offline) die('serve requires networking')
        await goOnline(peer, ws)
        console.error(`serving workspace ${b4a.toString(ws.key, 'hex')} — Ctrl+C to stop`)
        await new Promise(resolve => {
          process.once('SIGINT', resolve)
          process.once('SIGTERM', resolve)
        })
        break
      }

      default:
        console.log(USAGE)
        die(`unknown command: ${command}`)
    }
  } catch (err) {
    console.error(`orchard: ${err.message}`)
    exitCode = 1
  } finally {
    await peer.close()
  }
  process.exit(exitCode)
}

main()
