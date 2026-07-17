import test from 'brittle'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { EVENT, ROLE, ACTOR_KIND, buildEvent, encodeEvent, fingerprint, attestMemberBinding, createBindingNonce } from '@orchard/protocol'
import { parseBootstrap, serializeBindingRequest, parseBindingRequest } from '@orchard/peer-core'
import { createPeer, tmpDir, replicate, sync, until } from '@orchard/testkit'

const idHex = actor => b4a.toString(actor.identityPublicKey, 'hex')

function messagePayload (overrides = {}) {
  return {
    channelId: 'main',
    kind: 'text',
    mediaType: 'text/markdown',
    text: 'hello',
    targets: ['*'],
    replyTo: null,
    threadId: null,
    correlationId: null,
    labels: {},
    ...overrides
  }
}

async function createHumanWorkspace (t) {
  const human = await createPeer(t)
  const ws = await human.createWorkspace({
    name: 'orchard-lab',
    displayName: 'Matt',
    actorKind: ACTOR_KIND.HUMAN
  })
  return { human, ws }
}

async function admitAgent (t, human, hws, { role = ROLE.WRITER, displayName = 'build-agent' } = {}) {
  const agent = await createPeer(t)
  replicate(t, human, agent)
  const aws = await agent.joinWorkspace(hws.capability, {
    displayName,
    actorKind: ACTOR_KIND.AGENT
  })
  const request = aws.requestBinding({ role })
  // out-of-band step: human checks the device fingerprint before admitting
  t.is(fingerprint(request.binding.deviceKey), fingerprint(agent.actor.deviceKeyPair.publicKey))
  await hws.addMember(request)
  return { agent, aws, request }
}

test('workspace genesis: workspace record, owner member, main channel', async t => {
  const { human, ws } = await createHumanWorkspace(t)

  t.ok(ws.writable)
  t.is(ws.key.byteLength, 32)
  t.is(ws.capability.encryptionKey.byteLength, 32)

  const info = await ws.info()
  t.is(info.name, 'orchard-lab')
  t.is(info.owner, idHex(human.actor))
  t.is(info.workspaceId, b4a.toString(ws.key, 'hex'))

  const members = await ws.listMembers()
  t.is(members.length, 1)
  t.is(members[0].role, ROLE.OWNER)
  t.is(members[0].actorKind, ACTOR_KIND.HUMAN)
  t.is(members[0].displayName, 'Matt')
  t.ok(members[0].active)

  const channels = await ws.listChannels()
  t.is(channels.length, 1)
  t.is(channels[0].channelId, 'main')
})

test('owner sends a message to main and reads it back', async t => {
  const { human, ws } = await createHumanWorkspace(t)
  const event = await ws.sendMessage({ channelId: 'main', text: 'first post' })
  t.ok(event.eventId)

  const messages = await ws.listMessages('main')
  t.is(messages.length, 1)
  t.is(messages[0].text, 'first post')
  t.is(messages[0].channelId, 'main')
  t.is(messages[0].author, idHex(human.actor))
  t.is(messages[0].eventId, b4a.toString(event.eventId, 'hex'))
})

test('sendMessage to unknown channel throws locally', async t => {
  const { ws } = await createHumanWorkspace(t)
  await t.exception(ws.sendMessage({ channelId: 'nope', text: 'x' }), /channel/i)
})

test('createChannel isolates message listings per channel', async t => {
  const { ws } = await createHumanWorkspace(t)
  await ws.createChannel('dev', { name: 'dev chatter' })

  const channels = await ws.listChannels()
  t.alike(channels.map(c => c.channelId).sort(), ['dev', 'main'])

  await ws.sendMessage({ channelId: 'main', text: 'to main' })
  await ws.sendMessage({ channelId: 'dev', text: 'to dev' })

  const main = await ws.listMessages('main')
  const dev = await ws.listMessages('dev')
  t.is(main.length, 1)
  t.is(dev.length, 1)
  t.is(main[0].text, 'to main')
  t.is(dev[0].text, 'to dev')

  await t.exception(ws.createChannel('Bad Name!'), /channel/i)
})

test('core slice: agent authenticates, joins, and messages converge', async t => {
  const { human, ws: hws } = await createHumanWorkspace(t)
  const { agent, aws } = await admitAgent(t, human, hws)

  await until(async () => {
    await hws.update()
    await aws.update()
    return aws.writable
  }, { message: 'agent to become writable' })

  await aws.sendMessage({ channelId: 'main', text: 'hello from agent' })
  await sync(hws, aws)

  for (const side of [hws, aws]) {
    const messages = await side.listMessages('main')
    t.is(messages.length, 1)
    t.is(messages[0].text, 'hello from agent')
    t.is(messages[0].author, idHex(agent.actor))
    t.is(messages[0].actorKind, ACTOR_KIND.AGENT)
  }

  const members = await hws.listMembers()
  t.is(members.length, 2)
  t.alike(await hws.base.hash(), await aws.base.hash())
})

test('reader member never becomes writable', async t => {
  const { human, ws: hws } = await createHumanWorkspace(t)
  const { aws } = await admitAgent(t, human, hws, { role: ROLE.READER, displayName: 'observer' })

  await sync(hws, aws)
  const member = (await hws.listMembers()).find(m => m.displayName === 'observer')
  t.ok(member)
  t.is(member.role, ROLE.READER)
  t.ok(member.active)
  t.absent(aws.writable)
  await t.exception(aws.sendMessage({ channelId: 'main', text: 'nope' }), /writable/i)

  // reader still reads replicated history
  await hws.sendMessage({ channelId: 'main', text: 'broadcast' })
  await sync(hws, aws)
  const messages = await aws.listMessages('main')
  t.is(messages.length, 1)
  t.is(messages[0].text, 'broadcast')
})

test('kernel drops event whose writerKey is not the appending core', async t => {
  const { human, ws } = await createHumanWorkspace(t)
  await ws.sendMessage({ channelId: 'main', text: 'legit' })

  const forged = buildEvent({
    workspaceId: ws.key,
    type: EVENT.MESSAGE_ADD,
    writerKey: crypto.randomBytes(32), // not the core this gets appended to
    payload: messagePayload({ text: 'forged' }),
    actor: human.actor
  })
  await ws.base.append(encodeEvent(forged))
  await ws.update()

  const messages = await ws.listMessages('main')
  t.is(messages.length, 1)
  t.is(messages[0].text, 'legit')
})

test('duplicate eventId applies once', async t => {
  const { human, ws } = await createHumanWorkspace(t)
  const event = buildEvent({
    workspaceId: ws.key,
    type: EVENT.MESSAGE_ADD,
    writerKey: ws.writerKey,
    payload: messagePayload({ text: 'once' }),
    actor: human.actor
  })
  const buf = encodeEvent(event)
  await ws.base.append(buf)
  await ws.base.append(buf)
  await ws.update()

  const messages = await ws.listMessages('main')
  t.is(messages.length, 1)
  t.is(messages[0].text, 'once')
})

test('removed member loses write access, history is retained', async t => {
  const { human, ws: hws } = await createHumanWorkspace(t)
  const { agent, aws } = await admitAgent(t, human, hws)

  await until(async () => {
    await hws.update()
    await aws.update()
    return aws.writable
  }, { message: 'agent to become writable' })
  await aws.sendMessage({ channelId: 'main', text: 'before removal' })
  await sync(hws, aws)

  await hws.removeMember(agent.actor.identityPublicKey, { reason: 'decommissioned' })
  await until(async () => {
    await hws.update()
    await aws.update()
    return !aws.writable
  }, { message: 'agent to lose write access' })

  const member = (await hws.listMembers()).find(m => m.identity === idHex(agent.actor))
  t.absent(member.active)
  await t.exception(aws.sendMessage({ channelId: 'main', text: 'after removal' }), /writable/i)

  const messages = await hws.listMessages('main')
  t.is(messages.length, 1)
  t.is(messages[0].text, 'before removal')
})

test('restart: identity, registry, and workspace state persist on disk', async t => {
  const dir = tmpDir(t)
  const peer1 = await createPeer(t, { dir })
  const identityBefore = idHex(peer1.actor)
  const ws1 = await peer1.createWorkspace({
    name: 'persist-lab',
    displayName: 'Matt',
    actorKind: ACTOR_KIND.HUMAN
  })
  const keyHex = b4a.toString(ws1.key, 'hex')
  await ws1.createChannel('dev')
  await ws1.sendMessage({ channelId: 'dev', text: 'durable' })
  await peer1.close()

  const peer2 = await createPeer(t, { dir })
  t.is(idHex(peer2.actor), identityBefore)
  t.is(peer2.listWorkspaces().length, 1)
  t.is(peer2.listWorkspaces()[0].key, keyHex)

  const ws2 = await peer2.openWorkspace(keyHex)
  const info = await ws2.info()
  t.is(info.name, 'persist-lab')
  const channels = await ws2.listChannels()
  t.alike(channels.map(c => c.channelId).sort(), ['dev', 'main'])
  const messages = await ws2.listMessages('dev')
  t.is(messages.length, 1)
  t.is(messages[0].text, 'durable')
  t.ok(ws2.writable)
})

test('message id strings survive the wire round trip', async t => {
  const { ws } = await createHumanWorkspace(t)
  const first = await ws.sendMessage({ channelId: 'main', text: 'root' })
  const rootId = b4a.toString(first.eventId, 'hex')
  await ws.sendMessage({
    channelId: 'main',
    text: 'reply',
    replyTo: rootId,
    threadId: rootId,
    correlationId: 'job-42'
  })
  const messages = await ws.listMessages('main')
  t.is(messages.length, 2)
  t.is(messages[1].replyTo, rootId)
  t.is(messages[1].threadId, rootId)
  t.is(messages[1].correlationId, 'job-42')
})

test('removed member can be re-admitted (ADR 0003)', async t => {
  const { human, ws: hws } = await createHumanWorkspace(t)
  const { agent, aws } = await admitAgent(t, human, hws)
  await until(async () => {
    await hws.update()
    await aws.update()
    return aws.writable
  }, { message: 'agent to become writable' })

  await hws.removeMember(agent.actor.identityPublicKey, { reason: 'rotating device' })
  await until(async () => {
    await hws.update()
    await aws.update()
    return !aws.writable
  }, { message: 'agent to lose write access' })

  // a fresh binding on the OLD writer core must NOT re-admit: the removed
  // member could have appended withheld events to that core while removed
  const staleRequest = aws.requestBinding({ role: ROLE.WRITER })
  await hws.addMember(staleRequest)
  await hws.update()
  const afterStale = (await hws.listMembers()).find(m => m.identity === idHex(agent.actor))
  t.absent(afterStale.active, 'old writer core is never re-bound')

  // re-admission needs a never-before-bound core: rejoin mints one
  const aws2 = await agent.rejoinWorkspace(b4a.toString(hws.key, 'hex'), {
    displayName: 'build-agent',
    actorKind: ACTOR_KIND.AGENT
  })
  t.unlike(aws2.writerKey, staleRequest.binding.writerKey, 'rejoin mints a fresh writer core')
  const request = aws2.requestBinding({ role: ROLE.WRITER })
  await hws.addMember(request)
  await until(async () => {
    await hws.update()
    await aws2.update()
    return aws2.writable
  }, { message: 'agent to be re-admitted' })

  const member = (await hws.listMembers()).find(m => m.identity === idHex(agent.actor))
  t.ok(member.active)
  t.is(member.role, ROLE.WRITER)
  await aws2.sendMessage({ channelId: 'main', text: 'back online' })
  await sync(hws, aws2)
  const messages = await hws.listMessages('main')
  t.is(messages.length, 1)
  t.is(messages[0].text, 'back online')
})

test('a writer core is never rebound to another identity', async t => {
  const { human, ws: hws } = await createHumanWorkspace(t)
  const { aws } = await admitAgent(t, human, hws)

  const thief = await createPeer(t)
  replicate(t, human, thief)
  const tws = await thief.joinWorkspace(hws.capability, {
    displayName: 'thief',
    actorKind: ACTOR_KIND.AGENT
  })
  // a candidate-signed binding claiming the existing agent's writer core
  const binding = {
    workspaceId: tws.key,
    identityKey: thief.actor.identityPublicKey,
    deviceKey: thief.actor.deviceKeyPair.publicKey,
    writerKey: aws.writerKey,
    role: ROLE.WRITER,
    actorKind: ACTOR_KIND.AGENT,
    displayName: 'thief',
    nonce: createBindingNonce(),
    issuedAtMs: Date.now()
  }
  const bindingProof = attestMemberBinding(binding, thief.actor)
  await hws.addMember({ binding, bindingProof })
  await hws.update()

  const members = await hws.listMembers()
  t.is(members.length, 2) // owner + original agent only
  t.absent(members.find(m => m.identity === idHex(thief.actor)))
})

test('non-admin members cannot manage membership', async t => {
  const { human, ws: hws } = await createHumanWorkspace(t)
  const { aws } = await admitAgent(t, human, hws) // plain writer
  await until(async () => {
    await hws.update()
    await aws.update()
    return aws.writable
  }, { message: 'agent to become writable' })

  const candidate = await createPeer(t)
  replicate(t, human, candidate)
  const cws = await candidate.joinWorkspace(hws.capability, {
    displayName: 'candidate',
    actorKind: ACTOR_KIND.AGENT
  })
  const request = cws.requestBinding({ role: ROLE.WRITER })
  await t.exception(aws.addMember(request), /owner\/admin/i)
  await t.exception(aws.removeMember(human.actor.identityPublicKey), /owner\/admin/i)
  // the owner cannot be removed even by the owner
  await t.exception(hws.removeMember(human.actor.identityPublicKey), /owner/i)
})

test('parseBootstrap: one grammar for every shell', async t => {
  t.is(parseBootstrap(undefined), undefined)
  t.is(parseBootstrap(''), undefined)
  t.is(parseBootstrap('public'), undefined)
  t.alike(parseBootstrap('127.0.0.1:49737, 10.0.0.2:4001'), ['127.0.0.1:49737', '10.0.0.2:4001'])
  t.exception(() => parseBootstrap('nonsense'), /bootstrap/i)
  t.exception(() => parseBootstrap('host:notaport'), /bootstrap/i)
  t.exception(() => parseBootstrap('host:0'), /bootstrap/i)
})

test('a consumed binding request cannot be replayed for re-admission', async t => {
  const { human, ws: hws } = await createHumanWorkspace(t)
  const { agent, aws, request } = await admitAgent(t, human, hws)
  await until(async () => {
    await hws.update()
    await aws.update()
    return aws.writable
  }, { message: 'agent to become writable' })

  await hws.removeMember(agent.actor.identityPublicKey, { reason: 'compromised' })
  await until(async () => {
    await hws.update()
    await aws.update()
    return !aws.writable
  }, { message: 'agent to lose write access' })

  // replaying the original captured request: appended, but the kernel refuses
  // the consumed nonce, so the member stays removed
  await hws.addMember(request)
  await hws.update()
  const replayed = (await hws.listMembers()).find(m => m.identity === idHex(agent.actor))
  t.absent(replayed.active, 'replayed binding must not re-admit')

  // a fresh request (new nonce, fresh consent, never-before-bound writer
  // core) does re-admit
  const aws2 = await agent.rejoinWorkspace(b4a.toString(hws.key, 'hex'), {
    displayName: 'build-agent',
    actorKind: ACTOR_KIND.AGENT
  })
  const fresh = aws2.requestBinding({ role: ROLE.WRITER })
  await hws.addMember(fresh)
  await until(async () => {
    await hws.update()
    await aws2.update()
    return aws2.writable
  }, { message: 'agent to be re-admitted with fresh consent' })
  t.ok(aws2.writable)
})

test('system-kind messages are reserved for owner/admin', async t => {
  const { human, ws: hws } = await createHumanWorkspace(t)
  const { aws } = await admitAgent(t, human, hws)
  await until(async () => {
    await hws.update()
    await aws.update()
    return aws.writable
  }, { message: 'agent to become writable' })

  // plain writer's system message is dropped by the kernel
  await aws.sendMessage({ channelId: 'main', text: 'fake notice', kind: 'system' })
  // owner's system message is applied
  await hws.sendMessage({ channelId: 'main', text: 'real notice', kind: 'system' })
  await sync(hws, aws)

  for (const side of [hws, aws]) {
    const messages = await side.listMessages('main')
    t.is(messages.length, 1)
    t.is(messages[0].text, 'real notice')
    t.is(messages[0].kind, 'system')
  }
})

test('genesis is only accepted from the bootstrap core', async t => {
  const { human, ws: hws } = await createHumanWorkspace(t)
  const { agent, aws } = await admitAgent(t, human, hws)
  await until(async () => {
    await hws.update()
    await aws.update()
    return aws.writable
  }, { message: 'agent to become writable' })

  // an admitted writer appends a forged genesis from its own core
  const forged = buildEvent({
    workspaceId: aws.key,
    type: EVENT.WORKSPACE_GENESIS,
    writerKey: aws.writerKey,
    payload: {
      schemaVersion: 1,
      workspaceName: 'hijacked',
      displayName: 'evil',
      actorKind: ACTOR_KIND.AGENT
    },
    actor: agent.actor
  })
  await aws.base.append(encodeEvent(forged))
  await sync(hws, aws)

  for (const side of [hws, aws]) {
    const info = await side.info()
    t.is(info.name, 'orchard-lab', 'workspace record must be unchanged')
    t.is(info.owner, idHex(human.actor))
  }
})

test('binding request v2 JSON transport round trip', async t => {
  const { ws } = await createHumanWorkspace(t)
  const request = ws.requestBinding({ role: ROLE.WRITER })
  const parsed = parseBindingRequest(serializeBindingRequest(request))
  t.alike(parsed.binding.identityKey, request.binding.identityKey)
  t.alike(parsed.binding.nonce, request.binding.nonce)
  t.is(parsed.binding.issuedAtMs, request.binding.issuedAtMs)
  t.alike(parsed.bindingProof, request.bindingProof)
  // v1 requests (no nonce) are rejected, not half-parsed
  const legacy = JSON.parse(serializeBindingRequest(request))
  legacy.orchardBindingRequest = 1
  delete legacy.nonce
  delete legacy.issuedAtMs
  t.exception(() => parseBindingRequest(JSON.stringify(legacy)), /binding request/i)
})
