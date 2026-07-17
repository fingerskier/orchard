# Orchard: Pear Peer Messaging Core

> Working design plan for a private, distributed messaging system whose authorized peers may be humans, AI agents, or other services.
>
> **Status:** Proposed MVP architecture  
> **Target stack:** Pear Runtime, Bare, Hyperswarm, Corestore, Autobase, HyperDB, blind-pairing, keet-identity-key  
> **Prepared:** 2026-07-10

## 1. Executive summary

Orchard is a small messaging substrate, not an agent framework.
It gives authorized peers a durable shared conversation log with cryptographic identity, offline operation, peer-to-peer replication, and no required central message server.

The recommended unit of isolation is an **encrypted workspace**.
Each workspace owns an independent Autobase and encryption capability.
A peer may discover or connect to other nodes, but it can read workspace data only if it has the workspace read capability, and it can write accepted events only if its writer key and identity are active members.

Human and AI peers use the same protocol.
Their difference is descriptive and operational:
- A human peer normally uses an Electron UI or webapp.
- An AI peer normally uses a headless Bare process connected to an external agent runtime over a narrow local adapter.
- Every actor receives its own identity.  An AI agent must not borrow a human owner's identity seed.
- Authorization depends on identity and workspace role, never on whether the actor claims to be human or AI.

The MVP should support one default channel per workspace, signed text messages, controlled invitations, durable history, offline catch-up, member removal for future writes, and a desktop plus headless client. Tool execution, model hosting, workflow scheduling, attachments, and rich multi-channel collaboration remain outside the base layer.

---

## 2. Goals

1. **Private workspaces** that only invited peers can decrypt.
2. **Authorized writes** from explicitly admitted identities and devices.
3. **Portable actor identity** across reinstalls or devices, with separate device keys.
4. **Human and AI parity** at the messaging protocol boundary.
5. **Durable, offline-first history** that converges when peers reconnect.
6. **No required central message broker or database.**
7. **A narrow integration surface** so an AI runtime can consume and produce messages without owning P2P keys or storage internals.
8. **Deterministic replicated state** that tolerates concurrent writers and Autobase reordering.
9. **Explicit security limitations** around revocation, deletion, metadata, and compromised members.

## 3. Non-goals for the MVP

- Running language models or managing model credentials.
- Tool execution, shell access, MCP orchestration, or autonomous workflows.
- Public rooms or anonymous participation.
- Per-message confidentiality inside a workspace.
- File transfer, images, audio, or large attachments.
- Search across many workspaces.
- Read receipts, typing indicators, reactions, or presence history.
- Byzantine consensus among hostile administrators.
- Guaranteed permanent availability when every data-holding peer is offline.
- Erasing data already replicated to another authorized peer.

The message core should remain boring in the best way: a sturdy encrypted pipe with memory.

---

## 4. Recommended product shape

### 4.1 Applications

| Component | Audience | Responsibility |
|---|---|---|
| `orchard-desktop` | Human users | Electron renderer, member management, conversation UI, local settings, system-level features |
| `orchard-webapp` (stretch) | Human users | Browser renderer, member management, conversation UI, local settings. **Stretch goal**: a browser cannot join Hyperswarm directly, so this requires a local gateway peer or relay design that does not exist yet. Do not let it drive core schema/API decisions. |
| `orchard-cli` | Human users | Minimal terminal client over the same local API; the first human shell for the core slice |
| `orchard-peer` | Shared core | Bare-compatible identity, storage, replication, authorization, schemas, and messaging |
| `orchard-agent` | AI/service peers | Headless Bare host with a JSON Lines adapter to an external agent process |
| `orchard-testkit` | Developers | Multi-peer fixtures, deterministic convergence tests, fault injection |

### 4.2 Core rule

**One workspace equals one independently encrypted Autobase.**

This gives clean isolation:
- Sharing Workspace A does not reveal Workspace B.
- Revoking or rotating one workspace does not disturb others.
- A future multi-room account can hold many workspace descriptors without combining their message histories.

The MVP UI may expose only one workspace at a time, while the storage design remains multi-workspace-ready.

---

## 5. System architecture

```mermaid
flowchart LR
  subgraph HumanPeer[Human peer]
    UI[Electron renderer]
    PRE[Preload bridge]
    MAIN[Electron main]
    WORKER[Bare peer worker]
    UI <--> PRE <--> MAIN <--> WORKER
  end

  subgraph AgentPeer[AI or service peer]
    MODEL[External agent runtime]
    ADAPTER[JSONL local adapter]
    HEADLESS[Bare headless peer]
    MODEL <--> ADAPTER <--> HEADLESS
  end

  WORKER <--> SWARM[Hyperswarm encrypted connections]
  HEADLESS <--> SWARM

  WORKER --> STORE1[(Corestore)]
  HEADLESS --> STORE2[(Corestore)]

  STORE1 --> BASE1[Workspace Autobase + HyperDB view]
  STORE2 --> BASE2[Workspace Autobase + HyperDB view]

  SWARM -. optional availability .-> BLIND[(Blind peer)]
```

### 5.1 Process boundaries

For desktop, keep Pear and Holepunch modules inside a Bare worker.
The Electron renderer remains a normal web view and reaches the worker through a narrow preload bridge and framed local IPC.

For an AI peer, run the same peer core in a headless Bare process.
Connect the model or automation runtime through JSON Lines over stdin/stdout for the first cut, with logs on stderr.
A local socket can replace JSONL later without changing the replicated protocol.

This split keeps model SDKs, API tokens, prompt handling, and tool permissions outside the cryptographic replication core.

### 5.2 Data path

```text
Local command
  -> validate and normalize
  -> compact-encode canonical unsigned event
  -> sign with actor device key
  -> append to local Autobase writer
  -> replicate through Hyperswarm
  -> deterministically verify and apply on every peer
  -> update HyperDB materialized view
  -> emit local UI/agent event
```

---

## 6. Trust and access model

Access has three distinct rings. They should not be collapsed into one vague idea of “connected.”

| Ring | Question | Enforcement |
|---|---|---|
| Discovery/connectivity | Can this node find or open a network stream? | Hyperswarm topic or direct peer key |
| Read capability | Can it decrypt and replicate workspace contents? | Workspace Autobase key plus encryption capability |
| Write authority | Will its events be accepted into the materialized state? | Autobase writer membership plus app-level identity and role verification |

A network connection is not membership. Possession of a discovery topic is not permission to read. Possession of a read capability is not permission to write.

### 6.1 Roles

| Role | Read | Send messages | Manage members | Autobase indexer in MVP |
|---|---:|---:|---:|---:|
| Owner | Yes | Yes | Yes | Yes |
| Admin | Yes | Yes | Yes | No initially |
| Writer | Yes | Yes | No | No |
| Reader | Yes | No | No | No |

Recommended MVP simplification:

- Create one owner at workspace genesis.
- Add all non-owner writers as non-indexer writers.
- Support `Writer` first.
- Keep `Admin` and `Reader` in the schema, but gate them behind tests before exposing them in the UI.

Keeping ordinary members out of the indexer set avoids changing quorum behavior whenever a disposable agent joins.

### 6.2 Human versus AI

`actorKind` is one of:

```text
human | agent | service
```

It affects presentation and routing policy only.
It does not grant trust.

Every AI agent should have:
- its own stable identity,
- its own device key,
- its own Autobase writer key,
- an optional controller identity,
- an optional controller-signed delegation statement,
- a bounded workspace role.

Fields such as model name, provider, version, or capabilities are labels unless a trusted controller signs them. The UI should not present self-asserted metadata as verified fact.

---

## 7. Identity model

Use `keet-identity-key` for a stable actor identity and per-device attestation.

### 7.1 Keys

| Key | Lifetime | Purpose |
|---|---|---|
| Identity root derived from mnemonic | Long-lived | Stable public identity and device attestation |
| Device signing key | Per installation/device | Signs messages and membership requests |
| Autobase writer key | Per workspace/device | Owns the peer's append-only writer core |
| Hyperswarm/DHT key | Runtime/device | Authenticated transport and peer connectivity |

Do not reuse one key for every purpose.

### 7.2 Local secret handling

- Persist the identity mnemonic in the app's private storage, preferably through the OS credential vault or an encrypted local keystore.
- Never expose the mnemonic through renderer IPC or the agent JSONL interface.
- Export or recovery must be an explicit, separate flow.
- Logs must contain only shortened fingerprints, never secret keys, invite secrets, or message plaintext by default.

### 7.3 Binding a writer to an identity

A member admission record binds together:
- workspace ID,
- actor identity public key,
- device public key and device proof,
- Autobase writer key,
- role,
- actor kind,
- optional controller identity and delegation proof.

Every later event must satisfy all of the following:
1. Its application signature verifies against the claimed identity and attested device.
2. Its `node.from.key` matches an active writer key bound to that identity.
3. The identity has the required role at that point in the current linearized history.
4. The event includes the workspace ID and protocol version in the signed bytes.

This prevents a valid member from relabeling another writer's data as its own.

---

## 8. Invitations and admission

> **Superseded in part by [ADR 0001](docs/decisions/0001-reads-are-bearer-capability.md)
> (2026-07-17):** read access is a bearer capability and approval gates writes
> only. The capability-disclosure-after-approval step in §8.2, the
> request-only invite framing in §8.4, and the `invite.create`/`invite.revoke`
> event types in §10.2 are no longer part of v1. Blind pairing remains an
> optional later UX improvement, not a security gate.

Use `blind-pairing` for the bootstrap exchange, then commit membership through the replicated log.

### 8.1 Invite properties

An invite record should include:
- random invite ID,
- workspace/base fingerprint,
- intended role,
- intended actor kind, optional and advisory,
- expiry hint,
- maximum uses, normally one,
- creator identity,
- revoked/consumed state,
- human-readable label such as `Build Agent on Lab PC`.

### 8.2 Admission flow

```mermaid
sequenceDiagram
  participant O as Owner/Admin peer
  participant C as Candidate peer
  participant B as Workspace Autobase

  O->>B: Append invite.create
  O-->>C: Share blind-pairing invite code out of band
  C->>O: Pairing request with identity, device proof, writer key, actor metadata
  O->>O: Verify request and show fingerprint
  O->>B: Append admin-signed member.add
  B->>B: Deterministically validate authorization
  B->>B: host.addWriter(candidateWriter, indexer=false) when role permits writing
  O-->>C: Confirm bootstrap key and encryption capability
  C->>B: Open, replicate, and build the workspace view
```

### 8.3 Approval policy

Default to explicit owner/admin approval.
Invite expiry is useful at the live pairing boundary, but wall-clock checks must not decide replicated state inside Autobase `apply`, because peers can have different clocks and Autobase may rewind and replay events.

The committed, admin-signed `member.add` event is authoritative.
This keeps the replicated result deterministic.

### 8.4 Invite leakage

Treat an invite code as a temporary capability, not a password and not an identity.
A leaked code may permit a join request, but default approval should still show the candidate's identity fingerprint before admission.

---

## 9. Revocation and rotation

Revocation has two different meanings.

### 9.1 Revoke future writes

An authorized `member.remove` event should:
- mark the member inactive in the view,
- call `host.removeWriter(writerKey)` where valid,
- reject later events from that writer during deterministic application,
- retain prior messages as historical records.

If a message and removal are concurrent, the current Autobase linearized order decides the result. A message ordered before removal remains accepted; one ordered after removal is rejected.

### 9.2 Revoke future reads

Removing a writer does **not** make a previously shared workspace encryption capability disappear from that peer's disk or memory.

Strong future-read revocation requires a workspace epoch rotation:
1. Create a new encrypted Autobase with a new read capability.
2. Add retained members to the new epoch.
3. Append a signed `workspace.rotate` pointer in the old workspace.
4. Stop writing sensitive data to the old epoch.
5. Optionally copy a bounded, policy-approved history into the new workspace.

This is a hard boundary, not a UI detail.
The MVP may ship write revocation first, but must state clearly that read revocation requires rotation.

---

## 10. Replicated event protocol

Use generated compact encodings through Hyperschema and HyperDispatch for replicated records. Use plain JSON only across local IPC.

### 10.1 Event envelope

Conceptual form:
```json
{
  "version": 1,
  "workspaceId": "<32-byte id>",
  "eventId": "<16-byte random id>",
  "type": "message.add",
  "authorIdentity": "<public key>",
  "authorDevice": "<public key>",
  "writerKey": "<Autobase writer key>",
  "createdAtMs": 1783699200000,
  "payload": "<type-specific compact payload>",
  "proof": "<signature over canonical unsigned event>"
}
```

Rules:
- `createdAtMs` is presentation metadata, not canonical ordering or authority.
- Current view order comes from Autobase application order.
- Event IDs provide idempotency and duplicate suppression.
- The signature covers protocol version, workspace, type, event ID, author keys, timestamp, and payload.
- Unknown event types trigger a controlled compatibility error or interrupt, never a best-guess parse.
- The apply function may use only the event, `node.from.key`, and replicated view state for authorization decisions.

### 10.2 MVP event types

| Event | Purpose |
|---|---|
| `workspace.genesis` | Defines workspace ID, owner, schema version, initial policy, and the default `main` channel |
| `channel.create` | Adds a named channel to the workspace; channel membership equals workspace membership |
| `invite.create` | Records an admission capability and requested role |
| `invite.revoke` | Invalidates an unused invite |
| `member.add` | Binds identity, device, writer key, role, and actor kind |
| `member.remove` | Removes future authority from a member/writer |
| `profile.set` | Updates display metadata for an active identity |
| `message.add` | Appends a durable message to an existing channel |

Deferred event types:

- `message.replace`
- `message.tombstone`
- `workspace.rotate`
- `member.promote`
- attachment/blob references
- reactions and receipts

### 10.3 Message payload
```json
{
  "channelId": "main",
  "kind": "text",
  "body": {
    "mediaType": "text/markdown",
    "text": "Check the controller fault log."
  },
  "targets": ["*"],
  "replyTo": null,
  "threadId": null,
  "correlationId": "optional-workflow-id",
  "labels": {
    "priority": "normal"
  }
}
```

Recommended first-cut limits:
- Multiple named channels per workspace; genesis creates `main`. `message.add` must reference an existing channel or it is rejected.
- Channel membership equals workspace membership; no per-channel ACL in MVP.
- `kind` is `text` or `system`.
- Maximum text size: 32 KiB UTF-8.
- Maximum encoded event size: 64 KiB.
- Maximum label count and key/value sizes are fixed in schema.
- No arbitrary nested metadata from untrusted callers.


### 10.4 Addressing semantics

`targets` controls UI and agent routing, not confidentiality.
Every reader in the workspace can decrypt every message.

Use a separate workspace when a message must be hidden from other workspace members.


### 10.5 Edits and deletion

The underlying system is append-only.

- An edit is a later replacement event referencing the original.
- A deletion is a tombstone in the current view.
- Neither operation guarantees that old plaintext disappears from another peer's replicated storage, backups, screenshots, or logs.

Do not expose “delete forever” wording.

---

## 11. Deterministic authorization in Autobase

The apply handler is the security kernel.
Keep it small, auditable, and deterministic.

Conceptual pseudocode:
```js
async function apply(nodes, view, host) {
  for (const node of nodes) {
    const event = Protocol.decode(node.value)

    if (!Protocol.verifyShape(event)) continue
    if (!verifyEventProof(event)) continue
    if (!b4a.equals(event.writerKey, node.from.key)) continue
    if (!event.workspaceId.equals(await view.workspaceId())) continue
    if (await view.hasEvent(event.eventId)) continue

    if (event.type === 'workspace.genesis') {
      if (!(await view.isEmpty())) continue
      if (!verifyGenesis(event, node.from.key)) continue
      await view.applyGenesis(event)
      continue
    }

    const member = await view.memberByWriter(node.from.key)
    if (!member || !member.active) continue
    if (!b4a.equals(member.identityKey, event.authorIdentity)) continue

    switch (event.type) {
      case 'member.add':
        if (!canManageMembers(member.role)) continue
        if (!verifyCandidateBinding(event.payload)) continue
        await view.addMember(event.payload)
        if (canWrite(event.payload.role)) {
          await host.addWriter(event.payload.writerKey, { indexer: false })
        }
        break

      case 'member.remove':
        if (!canManageMembers(member.role)) continue
        await view.removeMember(event.payload.identityKey)
        if (host.removeable(event.payload.writerKey)) {
          await host.removeWriter(event.payload.writerKey)
        }
        break

      case 'message.add':
        if (!canWrite(member.role)) continue
        if (!validMessage(event.payload)) continue
        await view.addMessage(event)
        break
    }
  }

  await view.flush()
}
```

Important implementation rules:
- No network calls, filesystem reads, local caches, environment variables, or wall-clock authorization inside `apply`.
- All mutable authorization state lives in the replicated view.
- Schema decoding must be bounded and fail closed.
- Invalid events are ignored and locally diagnosable without poisoning the view.
- Compatibility-breaking unknown events should interrupt with a clear upgrade requirement.
- Tests must compare final view hashes across peers after concurrent and reordered writes.

---

## 12. Materialized view

Use a HyperDB or Hyperbee-derived view with collections similar to:
```text
workspace
channels/by-id/<channelId>
members/by-identity/<identityKey>
members/by-writer/<writerKey>
invites/by-id/<inviteId>
messages/by-channel/<channelId>/<viewSequence>
messages/by-id/<eventId>
messages/by-thread/<threadId>/<viewSequence>
profiles/by-identity/<identityKey>
protocol/seen-events/<eventId>
```

The renderer and agent adapter read the view, not raw writer logs.

### 12.1 Ordering behavior

Autobase may reorder concurrent nodes while the system learns more causal information. The UI must tolerate a message moving slightly before the view settles.

Use:
- Autobase view order for canonical display order,
- wall-clock timestamps for friendly display only,
- event IDs for stable DOM keys and deduplication,
- optional “settled” indicators later if signed-length semantics prove useful to users.

---

## 13. Local application API

> **Superseded as a wire shape by [ADR 0004](docs/decisions/0004-jsonl-op-model-is-the-local-api.md)
> (2026-07-17):** the shipped JSONL `{op: ...}` protocol is the authoritative
> local API; the dotted `{command, body}` envelope below was never implemented.
> This section survives as the capability checklist (which operations and
> events must exist), and §13.4's routing defaults remain binding.

Expose the same logical API to desktop and headless hosts.

### 13.1 Commands

```text
identity.get
identity.fingerprint

workspace.create
workspace.open
workspace.list
workspace.createInvite
workspace.revokeInvite
workspace.join
workspace.approveJoin
workspace.rejectJoin
workspace.rotate

channel.create
channel.list

member.list
member.remove

message.send
message.list
message.get

sync.status
app.shutdown
```

### 13.2 Events

```text
identity.ready
workspace.ready
workspace.joinRequested
workspace.rotated
member.changed
message.added
message.reordered
sync.changed
peer.connected
peer.disconnected
warning
error
```

### 13.3 Example agent JSONL contract

Input to the agent runtime:
```json
{"event":"message.added","workspaceId":"w1","message":{"id":"m1","author":"abc123","actorKind":"human","text":"Summarize the latest test result.","targets":["agent:def456"]}}
```

Output from the agent runtime:
```json
{"command":"message.send","workspaceId":"w1","body":{"mediaType":"text/markdown","text":"The last run passed 118 of 120 tests."},"replyTo":"m1","correlationId":"job-42"}
```

The peer host must validate every adapter command.
The external agent process never receives workspace encryption keys, identity mnemonics, or raw Corestore access.

### 13.4 Agent routing defaults

An agent should receive only:
- messages explicitly targeting its identity,
- broadcasts when its local policy allows them,
- replies in threads it has joined,
- system membership events needed for context.

Do not feed every workspace message into every model by default.
That becomes an expensive gossip furnace.

---

## 14. Repository layout

```text
orchard/
├─ apps/
│  ├─ desktop/
│  │  ├─ electron/
│  │  ├─ renderer/
│  │  ├─ workers/
│  │  └─ forge.config.js
│  ├─ webapp/               # stretch: requires gateway-peer design first
│  ├─ cli/
│  │  ├─ bin.mjs
│  │  └─ package.json
│  └─ agent/
│     ├─ bin.mjs
│     ├─ jsonl-adapter.mjs
│     └─ package.json
├─ packages/
│  ├─ peer-core/
│  │  ├─ src/
│  │  │  ├─ peer-core.js
│  │  │  ├─ identity.js
│  │  │  ├─ workspace.js
│  │  │  ├─ membership.js
│  │  │  ├─ messaging.js
│  │  │  ├─ network.js
│  │  │  ├─ view.js
│  │  │  └─ lifecycle.js
│  │  └─ index.js
│  ├─ protocol/
│  │  ├─ schema.js
│  │  ├─ src/
│  │  └─ spec/              # generated, reproducible artifacts
│  └─ testkit/
│     ├─ peer-fixture.js
│     ├─ convergence.js
│     └─ adversarial.js
├─ test/
│  ├─ unit/
│  ├─ integration/
│  ├─ convergence/
│  └─ security/
├─ package.json
└─ README.md
```

Use npm workspaces unless a specific Pear/Bare packaging limitation argues otherwise.
Pin the Holepunch dependency set rather than floating across versions during the MVP.

---

## 15. Implementation milestones

### Milestone 0: prove the vertical slice

Headless-first: two headless peers (a human-driven CLI peer and a JSONL agent peer), no Electron until Milestone 4.

Deliverables:
- Two headless peers connect.
- Each has separate storage.
- One peer invites the other.
- A signed `hello` message survives restart and offline catch-up.
- Shared core code runs without DOM or Electron imports.

Do not build any graphical UI before this works.

### Milestone 1: protocol and identity

Deliverables:
- Generated schemas for genesis, membership, and messages.
- Stable identity creation and loading.
- Per-device key bootstrap and proof verification.
- Canonical event encoder and signer.
- Bounded decoder with explicit protocol versioning.
- Secret-safe local storage boundary.

Exit checks:
- A modified payload fails proof verification.
- A valid signature replayed into another workspace fails.
- A writer key cannot claim another identity.

### Milestone 2: controlled membership

Deliverables:
- Workspace genesis.
- One-time invite creation and revocation.
- Pairing request carrying identity/device/writer binding.
- Owner approval flow.
- Deterministic `member.add` and `member.remove` handling.
- Writer addition as non-indexer.

Exit checks:
- An unapproved peer cannot read workspace contents.
- A read-capable non-writer cannot append accepted messages.
- A removed writer's later events are absent from the view.

### Milestone 3: durable messaging

Deliverables:
- `channel.create` and per-channel view queries; genesis creates `main`.
- `message.add` with markdown text.
- Message list and incremental subscription.
- Reply, thread, target, and correlation fields.
- Size limits and duplicate suppression.
- Offline send and reconnect synchronization.
- Deterministic view queries.

Exit checks:
- Three peers concurrently send messages and converge to the same view hash.
- Restarting any peer preserves identity, membership, and history.
- Duplicate event delivery does not duplicate a displayed message.

### Milestone 4: human and AI shells

Deliverables:
- Minimal desktop UI for messages, channels, member fingerprints, invites, and sync state.
- Webapp (stretch, only if a gateway-peer design is approved; must not reshape the core API).
- Headless agent binary.
- JSONL adapter with strict command validation.
- Actor badges for human, agent, and service.
- Controller/delegation display for agents.

Exit checks:
- A human can address an agent and receive a correlated reply.
- An agent sees only messages allowed by its local routing policy.
- Killing the external agent process does not corrupt the peer store.

### Milestone 5: resilience and security hardening

Deliverables:
- Fuzz tests for decoders and malformed events.
- Adversarial writer tests.
- Storage corruption and interrupted-shutdown recovery tests.
- Structured local diagnostics with secret redaction.
- Dependency lock and reproducible generated schemas.
- Workspace epoch rotation design, then implementation if read revocation is required for launch.

### Milestone 6: availability and release

Deliverables:
- Optional blind-peering client for offline availability.
- Configurable self-hosted blind-peer keys.
- Signed desktop builds.
- Pear OTA update path.
- Release-key backup and recovery procedure.
- Protocol compatibility matrix for rolling upgrades.

Blind peering is an availability aid, not an authorization authority.

---

## 16. Test plan

### 16.1 Unit tests

- Canonical encoding is byte-stable.
- Every event field is covered by the signature.
- Invalid lengths, enum values, and nested metadata are rejected.
- Membership role checks fail closed.
- Workspace ID prevents cross-room replay.
- Duplicate event IDs are ignored deterministically.

### 16.2 Convergence tests

Run at least three peers with independent Corestores.

Scenarios:
- Concurrent messages from all writers.
- Peer offline during membership changes.
- Network partition followed by reconnection.
- Concurrent message and member removal.
- Duplicate and delayed replication.
- Restart during view application.
- Reopen from only persisted local data, then catch up.

Assertion:

```text
all peers produce the same workspace state and view hash after convergence
```

### 16.3 Security tests

- Unknown writer attempts append.
- Active writer forges another identity.
- Valid event is replayed into another workspace.
- Candidate uses a revoked or consumed invite.
- Reader attempts to send.
- Removed writer appends after removal.
- Oversized message and decompression-style payload abuse.
- Malformed schema version.
- Agent adapter sends an unauthorized command.
- Renderer attempts to request mnemonic or raw keys.

### 16.4 Operational tests

- Two peers behind different NATs.
- Corporate or restrictive network failure reporting.
- No online holder, then one peer returns.
- Blind peer online while all members are offline.
- Desktop update during an active workspace.
- Storage migration across protocol-compatible app versions.

---

## 17. Threat model and limitations

| Threat or limitation | MVP response |
|---|---|
| Invite code leaks | One-time, expiring request capability plus explicit fingerprint approval |
| Message forgery | Identity/device proof plus writer-key binding |
| Unauthorized writer | Autobase writer membership and deterministic role checks |
| Removed writer keeps reading | Document limitation; rotate workspace encryption epoch for strong future-read revocation |
| Authorized member copies plaintext | Cannot be prevented cryptographically after decryption |
| Malicious writer floods data | Hard size limits, local throttling, removal; acknowledge residual bandwidth/storage risk |
| Clock manipulation | Clock is display-only; no wall-clock authorization inside replicated apply |
| Metadata observation | Encrypt content; document that timing, traffic volume, and some discovery metadata may remain observable |
| Blind peer compromise | Blind peer receives encrypted blocks without read capability; still treat availability metadata as exposed |
| Local machine compromise | OS keystore, least-privilege process boundaries, no renderer access to secrets |
| Prompt injection through messages | Messaging core executes nothing; agent adapter applies separate policy before models or tools |
| “Delete” expectations | Tombstone current view only; replicated history cannot be guaranteed erased |
| Dependency or protocol churn | Pin versions, integration tests, explicit schema version, staged upgrades |

### 17.1 Safety boundary for future agents

The base system should never translate a received message directly into a tool call.
A future orchestrator layer must separately decide:
- which identities may request actions,
- which tools an agent may use,
- what parameters are allowed,
- whether human approval is required,
- how outputs and artifacts are sandboxed,
- how secrets are withheld from conversation context.

Messaging is transport, not consent.

---

## 18. Availability model

Without an always-online holder, a workspace can become temporarily unavailable even though all keys and history still exist on offline devices.

MVP policy:
- Peer-to-peer availability is acceptable during development.
- Clearly show `no source currently reachable` rather than implying data loss.
- Add blind peering only after core authorization and convergence tests pass.
- Allow users to configure one or more blind peers by public key.
- Never send a blind peer the workspace read capability.

A small self-hosted blind peer is the sensible bridge between cloudless purity and the rude fact that laptops sleep.

---

## 19. Observability

Structured local logs should include:
- peer lifecycle and shortened fingerprints,
- workspace open/close events,
- connection counts and transport state,
- replication progress,
- accepted/rejected event counts by reason,
- current protocol and schema versions,
- view hash and Autobase health indicators,
- updater state.

Default redactions:
- message body,
- invite secret,
- encryption capability,
- mnemonic,
- private keys,
- full identity fingerprints unless explicitly exported for support.

Provide an opt-in diagnostic bundle containing redacted logs and non-secret topology information.

---

## 20. Acceptance criteria for the base system

The MVP is complete when all of the following are demonstrated:
1. A desktop human peer creates an encrypted workspace.
2. The owner issues a one-time invite and approves a headless AI peer by fingerprint.
3. Both exchange signed messages without a central broker.
4. Either peer may go offline, send later, reconnect, and converge.
5. A third unauthorized peer cannot decrypt history or create an accepted message.
6. Every displayed message verifies its actor identity and bound writer key.
7. A removed writer can no longer create accepted messages.
8. All peers converge after concurrent sends and network partitions.
9. Restart preserves identity, membership, and messages.
10. The AI runtime communicates only through the local adapter and never receives P2P secrets.
11. The UI distinguishes verified identity from unverified display metadata.
12. Documentation states that read revocation requires workspace rotation and deletion cannot erase remote copies.

---

## 21. Decisions to lock early

Recommended decisions:
1. **One workspace, one encrypted Autobase.**
2. **Owner is the sole MVP indexer; ordinary writers are non-indexers.**
3. **Every AI agent has a separate identity.**
4. **Multiple named channels per workspace; genesis creates `main`; channel membership equals workspace membership (no per-channel ACL); text-only messages.**
5. **Explicit owner approval for join requests.**
6. **Compact encoded replicated events; JSON only for local IPC.**
7. **No tool execution in the peer core.**
8. **Targets are routing hints, not confidentiality.**
9. **Write removal ships before strong read revocation, with the limitation prominently documented.**
10. **Blind peering is optional and comes after security/convergence tests.**

Questions that can remain open until after the vertical slice:
- Whether admins should become Autobase indexers. **Yes, eventually**
- Whether reader-only membership is worth MVP UI complexity.  **Can be post-MVP if necessary**
- Whether agent adapters use JSONL, a local socket, or both.  **JSONL all around**
- Whether multi-device identities share one actor profile automatically.  **No, separate**
- Whether workspace rotation copies any prior history.  **No, as long as readers can search history**
- Whether message replacement and tombstones belong in version 1 or version 2.  **Version 2**

---

## 22. Suggested first commit sequence

1. Fork or clone the current official production chat scaffold.
2. Extract all P2P code into a DOM-free `peer-core` package.
3. Add a headless Bare host using the same package.
4. Replace the tutorial message schema with versioned event envelopes.
5. Add identity creation, device attestation, and canonical signing.
6. Add `workspace.genesis` and deterministic view initialization.
7. Extend blind pairing to carry candidate identity, device proof, and writer key.
8. Add owner approval and admin-signed `member.add`.
9. Bind `node.from.key` to the admitted identity in `apply`.
10. Add `message.add`, view indexes, and desktop rendering.
11. Add the JSONL agent adapter and targeted reply example.
12. Add three-peer convergence and adversarial authorization tests.
13. Add member removal and document read-rotation semantics.
14. Add optional blind peering and release packaging only after the above stays green.

---

## 23. Reference implementation choices

Use the current Pear production shape rather than the smallest tutorial-only chat:
- Electron renderer and preload bridge remain thin.
- A Bare worker owns Hyperswarm, Corestore, Autobase, identity, and updates.
- Autobase provides the multi-writer event log and deterministic view application.
- Corestore namespaces isolate workspace storage.
- HyperDB or a Hyperbee-derived view serves indexed local reads.
- blind-pairing bootstraps membership without manually exposing raw keys.
- `keet-identity-key` signs actor data through portable identity and device proofs.
- Optional blind peering keeps encrypted cores reachable while writers are offline.

### Official references

- [Pear Docs](https://docs.pears.com/)
- [Pear desktop application architecture](https://docs.pears.com/explanation/pear-desktop-architecture/)
- [Reshape the chat into a production app](https://docs.pears.com/getting-started/build-a-peer-to-peer-chat/reshape-into-a-production-app)
- [Add Keet identity to a chat app](https://docs.pears.com/how-to/manage-identity/add-keet-identity-to-a-chat-app/)
- [Create a portable identity with Keet identity keys](https://docs.pears.com/how-to/manage-identity/create-a-portable-identity-with-keet-identity-key/)
- [Host multiple rooms in one chat app](https://docs.pears.com/how-to/connect-to-peers/host-multiple-rooms-in-one-chat-app/)
- [Add blind peering to a chat app](https://docs.pears.com/how-to/blind-peering/add-blind-peering-to-a-chat-app/)
- [Keep data available with blind peering](https://docs.pears.com/how-to/blind-peering/keep-data-available-with-blind-peering/)
- [Autobase repository and API](https://github.com/holepunchto/autobase)
- [Official Electron boilerplate](https://github.com/holepunchto/hello-pear-electron)
- [Official Bare boilerplate](https://github.com/holepunchto/hello-pear-bare)

---

## 24. Final recommendation

Build the first release as a **private, one-workspace message bus with identity-signed actors and explicit admission**. Give the desktop shell and headless agent shell equal status, but keep the external AI runtime outside the peer core.

The first convincing demo is simple:

> A human opens Orchard, admits a headless agent by fingerprint, sends it a targeted message, disconnects the network, reconnects later, and receives a signed reply. A third peer with no invite sees nothing useful.

That vertical slice proves the architecture without letting an entire agent platform sprout before the roots are tested.
