import test from 'brittle'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { ROLE, ACTOR_KIND } from '@orchard/protocol'
import { createPeer, until, sync } from '@orchard/testkit'
import {
  encodeInvite,
  decodeInvite,
  serializeBindingRequest,
  parseBindingRequest
} from '@orchard/peer-core'

async function testnet (t) {
  const net = await createTestnet(3)
  t.teardown(() => net.destroy())
  return net
}

test('invite code round-trips the workspace capability', async t => {
  const peer = await createPeer(t)
  const ws = await peer.createWorkspace({
    name: 'net-lab',
    displayName: 'Matt',
    actorKind: ACTOR_KIND.HUMAN
  })
  const invite = encodeInvite(ws.capability)
  t.ok(invite.startsWith('orchard:'))
  const capability = decodeInvite(invite)
  t.alike(capability.key, ws.capability.key)
  t.alike(capability.encryptionKey, ws.capability.encryptionKey)
  t.exception(() => decodeInvite('orchard:junk'), /invite/i)
})

test('binding request survives JSON transport', async t => {
  const human = await createPeer(t)
  const agent = await createPeer(t)
  const hws = await human.createWorkspace({
    name: 'net-lab',
    displayName: 'Matt',
    actorKind: ACTOR_KIND.HUMAN
  })
  const aws = await agent.joinWorkspace(hws.capability, {
    displayName: 'build-agent',
    actorKind: ACTOR_KIND.AGENT
  })
  const request = aws.requestBinding({ role: ROLE.WRITER })
  const wire = serializeBindingRequest(request)
  const parsed = parseBindingRequest(wire)
  t.alike(parsed.binding.identityKey, request.binding.identityKey)
  t.alike(parsed.binding.workspaceId, request.binding.workspaceId)
  t.alike(parsed.bindingProof, request.bindingProof)
  t.is(parsed.binding.role, ROLE.WRITER)
  await hws.addMember(parsed) // owner accepts the parsed request
  t.pass('parsed request admissible')
})

test('two peers sync over hyperswarm; catch-up after reconnect', async t => {
  const net = await testnet(t)
  const human = await createPeer(t)
  const agent = await createPeer(t)

  const hws = await human.createWorkspace({
    name: 'swarm-lab',
    displayName: 'Matt',
    actorKind: ACTOR_KIND.HUMAN
  })
  await human.startNetworking({ bootstrap: net.bootstrap })
  await human.joinSwarm(hws)

  const invite = encodeInvite(hws.capability)
  const aws = await agent.joinWorkspace(decodeInvite(invite), {
    displayName: 'build-agent',
    actorKind: ACTOR_KIND.AGENT
  })
  await agent.startNetworking({ bootstrap: net.bootstrap })
  await agent.joinSwarm(aws)

  // admission: request handed over out-of-band (paste), sync happens via swarm
  const request = parseBindingRequest(serializeBindingRequest(aws.requestBinding({ role: ROLE.WRITER })))
  await hws.addMember(request)
  await until(async () => {
    await hws.update()
    await aws.update()
    return aws.writable
  }, { message: 'agent writable over swarm', timeout: 30000 })

  await aws.sendMessage({ channelId: 'main', text: 'over the wire' })
  await sync(hws, aws, { timeout: 30000 })
  const messages = await hws.listMessages('main')
  t.is(messages.length, 1)
  t.is(messages[0].text, 'over the wire')

  // offline catch-up: agent drops off, owner keeps writing, agent reconnects
  await agent.stopNetworking()
  await hws.sendMessage({ channelId: 'main', text: 'while you were away' })
  await agent.startNetworking({ bootstrap: net.bootstrap })
  await agent.joinSwarm(aws)
  await sync(hws, aws, { timeout: 30000 })
  const caughtUp = await aws.listMessages('main')
  t.is(caughtUp.length, 2)
  t.is(caughtUp[1].text, 'while you were away')
  t.alike(await hws.base.hash(), await aws.base.hash())
})
