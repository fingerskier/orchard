# Orchard app, specification, and roadmap review

> **Review date:** 2026-07-13
> **Base revision:** `e519534` (`main` at review start)
> **Scope:** `README.md`, `PLAN.md`, all application and package source, tests,
> multi-device tooling and documentation, package metadata, and the maintained
> HyperDHT patch.
> **Verification baseline:** `npm test` passed 32 tests / 135 assertions.
> **Review posture:** findings only; no production code was changed.

## Executive verdict

Orchard has a credible headless vertical prototype: signed events, identity/device
proofs, writer-to-identity binding, an encrypted Autobase, deterministic role
checks, local persistence, real Hyperswarm replication, and a cross-process
human/agent demonstration all work under the covered paths. Those are valuable
foundations and the test suite is green.

The repository's status line should not be read as completed PLAN Milestones
0–3, and the app is not ready to freeze a durable v1 protocol or accept real
private-workspace use. The most important mismatch is conceptual, not cosmetic:
the current invite gives
the recipient the workspace decryption key before approval, so admission controls
writes but does not control reads. Several other roadmap exit gates are absent,
including a normative wire contract, mixed-version behavior, crash-safe secret
storage, identity/device recovery, three-writer concurrency, partition/reorder
tests, and a no-loss subscription contract.

There are also confirmed app defects in currently advertised workflows:

- a long-running `serve` process locks the storage directory, so another CLI
  command cannot use the same `--dir`;
- non-null `replyTo`, `threadId`, and `correlationId` values fail through the
  JSONL agent adapter;
- `follow` never reaches messages beyond the first 1,000 and is not safe across
  Autobase reorder;
- an invalid-role `join` mutates and attaches the workspace before returning an
  error, preventing a corrected retry in the same process;
- the multi-device guide recommends `--bootstrap public` for the real apps,
  but their parsers pass the literal string to HyperDHT, which rejects it; and
- no shipped client can remove a compromised member, and `admit` can report
  success for an authorization event the deterministic kernel rejected.

The right next move is a short contract-and-risk stabilization milestone before
adding the desktop shell. Treat the current build as a **two-peer headless
prototype with a bearer read capability**, then earn M1–M3 with executable gates.

## Current milestone reality

`README.md` says the core slice represents PLAN Milestones 0–3
(`README.md:7-9`). The evidence supports a narrower status:

| Milestone | Review status | Evidence-based disposition |
| --- | --- | --- |
| M0 — vertical slice | **Prototype passed** | Two processes connect, admit a writer, exchange signed messages, catch up, and reopen. The invite is an acknowledged shortcut and does not prove the planned confidentiality model (`PLAN.md:651-660`; `apps/cli/test/e2e.test.js:83-156`). |
| M1 — protocol and identity | **Partial** | Signing, bounded hand-coded codecs, identity persistence, and replay/workspace binding exist. Generated schemas, golden vectors, compatibility behavior, and secret-safe storage do not (`PLAN.md:664-677`; `packages/protocol/index.js:139-165`; `packages/peer-core/src/identity.js:9-27`). |
| M2 — controlled membership | **Blocked** | Writer admission/removal exists in the kernel, but the unapproved peer already has read access; one-use/revocable invites are not implemented; shells accept Admin without role-management/race coverage (`PLAN.md:679-692`; `packages/peer-core/src/wire.js:8-13`). |
| M3 — durable messaging | **Partial** | Channels, messages, two-peer catch-up, duplicate suppression, and graceful restart are covered. The defining three-writer, partition, reorder, crash-during-apply, and durable-subscription gates are absent (`PLAN.md:694-708,760-777`). |
| M4 — human and AI shells | **Early partial** | CLI and JSONL shells exist, but desktop, strict adapter validation, routing isolation, delegation display, and shell conformance do not (`PLAN.md:710-723`; `apps/agent/bin.mjs:105-197`). |
| M5 — resilience/security | **Not started as a gate** | The plan lists fuzzing, corruption, interrupted shutdown, diagnostics, and rotation, but supplies no exit checks (`PLAN.md:725-733`). |
| M6 — release | **Not started** | There is useful real-device replication tooling, but no release qualification, compatibility matrix, signed artifacts, update/rollback proof, or operational gates (`PLAN.md:735-745`; `docs/multi-device-testing.md:129-137`). |

## Strengths worth preserving

1. **The apply kernel has the right center of gravity.** It decodes, verifies the
   identity/device proof, binds `writerKey` to `node.from.key`, checks workspace
   scope, deduplicates event IDs, and then applies replicated role state
   (`packages/peer-core/src/workspace.js:27-79`).
2. **The identity-to-device proof chain is tested.** Tamper, cross-workspace
   replay, identity relabeling, and candidate-binding forgery all fail under the
   covered cases (`packages/protocol/test/protocol.test.js:88-124,183-208`).
3. **The tests exercise real storage and networking.** They include separate
   Corestores, a local DHT, reconnect catch-up, real child processes, and a full
   CLI/agent path (`packages/peer-core/test/swarm.test.js:57-103`;
   `packages/peer-core/test/swarm-cross-process.test.js:65-85`;
   `apps/cli/test/e2e.test.js:83-156`).
4. **The code fails closed on malformed signed records.** Size limits and most
   payload bounds are enforced before apply (`packages/protocol/index.js:24-40,426-475`;
   `packages/protocol/index.js:139-359`;
   `packages/peer-core/src/workspace.js:31-38`).
5. **Several limitations are candidly documented.** The README already warns
   that local secrets are plaintext, invites remain bearer capabilities, and key
   rotation is absent (`README.md:82-89`). The problem is milestone/status
   accounting, not an attempt to hide those caveats.

## Critical blockers

### C1. Approval does not control read access

The planned model separates connectivity, read capability, and write authority
(`PLAN.md:146-152`). Its admission sequence discloses the encryption capability
only after the authorized `member.add` (`PLAN.md:263-271`), and its invite-leakage
language says a leaked invite should permit only a join request
(`PLAN.md:282-285`).

The implemented invite is the base key plus encryption key
(`packages/peer-core/src/wire.js:8-13`). `joinWorkspace` immediately opens and
tracks that capability before approval (`packages/peer-core/src/peer.js:74-88`).
The multi-device reader deliberately syncs history with no admission, and its
documentation explicitly says that test does not exercise admission
(`tools/multi-device/peer.mjs:87-108`; `docs/multi-device-testing.md:129-137`).

The protocol advertises `INVITE_CREATE` and `INVITE_REVOKE`, but neither has a
payload codec or apply path (`packages/protocol/index.js:9-17,348-359`). There is
no invite ID in `member.add`, so expiry, maximum use, atomic consumption, role
binding, and revocation cannot be enforced.

**Impact:** a rejected candidate, leaked-code holder, or any reader can decrypt
existing and future history until an unimplemented workspace rotation occurs.
Approval determines active membership and, for writable roles, whether the
holder gains accepted write authority; it does not gate decryption.

**Required decision and exit:** either explicitly adopt a reusable bearer-read
capability product model, or implement blind pairing with an admin-signed invite
record, candidate binding, atomic first consumption, and capability disclosure
only after committed approval. Tests must cover unapproved, rejected, reused,
revoked, expired, role-escalated, and concurrently consumed invitations.

### C2. Unknown protocol/schema data is silently treated as healthy absence

The plan requires unknown types to cause a controlled compatibility error or
upgrade interrupt (`PLAN.md:341-347,478-484`). The decoder accepts exactly
protocol version 1 (`packages/protocol/index.js:466-475`), while genesis accepts
any `schemaVersion >= 1` without defining what that version controls
(`packages/protocol/index.js:167-170`). The apply loop catches every decode error
and silently continues (`packages/peer-core/src/workspace.js:31-36`).

**Impact:** an older peer can ignore a state- or security-affecting event and
continue presenting its view as healthy. There is no quarantine marker, minimum
compatible version, read-only degraded mode, view rebuild contract, or migration
path. Deferring rolling compatibility to M6 is too late once v1 bytes are durable
(`PLAN.md:735-745`).

**Required exit:** define protocol version versus schema/view version, N/N-1
read/write rules, feature negotiation, downgrade refusal, unknown-event
quarantine, migration/rebuild behavior, and mixed-version tests before declaring
the persistent format stable.

### C3. The replicated wire format exists in code but not as a normative contract

PLAN labels the envelope conceptual and calls for generated Hyperschema/
HyperDispatch artifacts (`PLAN.md:319-347,627-630`). The actual canonical bytes
depend on hand-written compact-encoding field order
(`packages/protocol/index.js:370-475`). Even the illustrated message differs:
PLAN nests `mediaType` and `text` under `body`, while the implementation encodes
them as flat payload fields (`PLAN.md:371-387`;
`packages/protocol/index.js:277-317`).

**Impact:** a second implementation cannot derive signed bytes or rejection
behavior from the specification. A refactor can accidentally change the durable
format without a fixture detecting it. Event tags exist for unsupported payloads,
and the attested application bytes include no explicit Orchard purpose/domain
prefix distinguishing an event from a member-binding proof.

**Required exit:** publish the exact tag registry, types, field order, integer
encoding, null/optional representation, identifier grammar, every payload,
canonical map ordering, signature domain, rejection rules, and genesis
invariants. Check in golden encode/decode/sign/verify vectors and run them in every
supported runtime.

### C4. Agent subscriptions do not provide no-loss delivery

PLAN acknowledges that Autobase may reorder view positions and promises
incremental subscriptions plus a `message.reordered` event
(`PLAN.md:506-514,552-562,694-708`). The view helper returns at most the first 1,000
records unless a caller overrides the limit (`packages/peer-core/src/view.js:25-30`).
Agent polling repeatedly reads that same first page and advances an in-memory
maximum sequence (`apps/agent/bin.mjs:84-93,168-173`).
The multi-device tool's `--watch` path also reads only that default page and
uses array length as its cursor (`tools/multi-device/peer.mjs:99-114`).

**Impact:** after a channel reaches 1,000 returned records, later messages are
never emitted by `follow`. A newly learned message that linearizes at or below the
stored sequence can be skipped; a reorder that moves an old message upward can
also duplicate delivery. Restart discards the cursor. These behaviors violate the
core promise that agents can reliably consume durable conversation history.

**Required exit:** use stable event IDs and an opaque view/frontier cursor; add
pagination, replay/resume, reset/reorder notifications, at-least-once semantics,
client deduplication, slow-consumer limits, and backpressure. Gate on more than
1,000 messages, process restart, partitions, reorder, overflow, and resume.

### C5. “Private” and “durable” lack a crash-safe secret and recovery boundary

PLAN makes durable history a core goal and places secret-safe local storage in M1
(`PLAN.md:11-16,29-39,664-677`). It separately asks for an OS vault or encrypted
keystore and explicit recovery (`PLAN.md:201-215`). Today the mnemonic/device seed
and every workspace encryption capability are written to adjacent plaintext JSON
files (`packages/peer-core/src/identity.js:9-27`;
`packages/peer-core/src/peer.js:40-55`). Writes use direct `writeFileSync`, with no
temporary file, atomic rename, backup, restrictive-mode setup, or schema/version
validation.

**Impact:** disk access yields both ciphertext and its keys, so “encrypted at
rest” does not protect a copied local profile. An interrupted metadata write can
make the only identity or capability registry unparsable. There is no supported
mnemonic import/export, workspace backup/restore, device replacement, owner
transfer, or lost-owner recovery.

**Required exit:** define acknowledgment and crash boundaries, use atomic and
versioned metadata writes, enforce platform-appropriate permissions, introduce a
keystore abstraction, and exercise backup/import/restore/device-loss/owner-loss
flows. No external/private alpha should proceed with release secrets stored this
way.

## High-priority app and specification findings

### H1. The documented `serve` workflow prevents other CLI commands

The README tells the human to start `serve` and keep it online, then use CLI
commands to read and reply (`README.md:27-28,54-57`). Every CLI invocation opens
its own `Peer` before entering the command `try` block (`apps/cli/bin.mjs:172-180`),
and `Peer.open` opens the Corestore for that directory
(`packages/peer-core/src/peer.js:26-32`). `serve` holds it until a signal
(`apps/cli/bin.mjs:310-318`).

**Observed:** while `serve` held a test directory, a second `workspaces` command
on that directory failed with `File descriptor could not be locked`. Because
`Peer.open` occurs outside the CLI `try`, the user sees a raw startup stack rather
than the normal `orchard:` error handling.

**Recommendation:** make one daemon/peer own the profile and route CLI commands
over local IPC, or remove the concurrent workflow from the documentation and
define one process per profile as a hard constraint. Add a same-profile process
test for the chosen design.

### H2. Reply, thread, and correlation fields are broken through JSONL

The replicated payload defines nullable identifiers as strings
(`packages/protocol/index.js:118-132,277-317`). The agent adapter converts all
three JSON strings to Buffers before calling `sendMessage`
(`apps/agent/bin.mjs:148-158`).

**Observed:** a non-null `replyTo` reaches the protocol as a Buffer and fails with
`ProtocolError: id string too long`. Existing tests set all three fields to null
(`packages/protocol/test/protocol.test.js:37-54`;
`packages/peer-core/test/workspace.test.js:9-21`).

**Recommendation:** first decide the exact ID grammars—event ID, thread ID, and
opaque correlation ID are not necessarily the same type—then preserve their JSON
representation through the adapter and add end-to-end non-null cases through
restart and replication.

### H3. Invalid `join` input leaves the agent in a poisoned partial state

`join` decodes and persists the capability, attaches the workspace, starts
networking, and only then validates the requested role
(`apps/agent/bin.mjs:107-117`).

**Observed:** an invalid role returned `role must be admin|writer|reader`; a
corrected `join` immediately afterward returned `workspace already open`.

**Recommendation:** validate the complete command before any side effect. Define
transactional/rollback behavior for commands that fail after opening storage or
networking, and test retry after every validation and startup failure.

### H4. PLAN and the shipped JSONL interface are different protocols

PLAN specifies dotted command/event names and a `{command, body}` shape
(`PLAN.md:518-579`). README and the implementation use `{op: ...}`, short names,
hyphenated operations, and different response events (`README.md:68-74`;
`apps/agent/bin.mjs:3-4,105-197`). The implementation has no API version,
capability handshake, stable error codes, unknown-field policy, maximum line
size, cancellation, or backpressure contract. Validation is largely `JSON.parse`
plus a switch (`apps/agent/bin.mjs:217-234`).

The PLAN routing boundary also says an agent should receive only targeted,
policy-allowed broadcasts and joined-thread replies (`PLAN.md:584-592`), while
`follow` emits every later message in a followed channel without inspecting
targets (`apps/agent/bin.mjs:84-93`).

**Recommendation:** choose one versioned local protocol before desktop IPC is
built. Generate validators and conformance fixtures shared by CLI, agent, worker,
and desktop; specify errors, lifecycle, cancellation, bounds, delivery semantics,
and local routing policy.

### H5. Portable identity conflicts with one identity → one device → one writer

The goals promise a portable actor identity across reinstalls/devices with
separate device keys (`PLAN.md:31-34,195-208`). The view stores a single device
and writer per identity, and admission permanently ignores any later record for
that identity (`packages/peer-core/src/workspace.js:123-155`). The owner is
irremovable (`packages/peer-core/src/workspace.js:158-173`). PLAN's later answer
that multi-device identities are “separate” does not settle whether the identity
is actor-wide or installation-wide (`PLAN.md:907-913`).

**Impact:** device replacement, compromised-device revocation, re-admission,
multi-device use, owner loss, and owner compromise have no safe lifecycle.

**Recommendation:** decide the identity cardinality now. If identities are
actor-wide, model identity → devices → per-workspace writers and specify add,
revoke, rotate, clone detection, recovery, and re-admission. If each installation
is a separate actor, remove portability claims and design explicit ownership
transfer.

### H6. Membership transitions and revocation cutoffs are underspecified

Only concurrent message/removal ordering is described (`PLAN.md:289-301`). There
is no transition/conflict table for duplicate identity or writer admission,
concurrent invite use, admin-versus-admin removal, self-removal, owner transfer,
promotion/demotion, re-entry, duplicate channels, or profile conflicts. Current
code silently uses first-wins/no-re-admission behavior
(`packages/peer-core/src/workspace.js:111-129,158-174`).

The existing removal test waits for the safe API to become non-writable, then
checks that the safe API refuses a send (`packages/peer-core/test/workspace.test.js:194-219`).
It does not inject withheld, pre-signed, concurrent, or malicious post-removal
writer nodes.

**Recommendation:** publish a per-event state-transition table with authority,
preconditions, idempotency, conflict result, and writer-set mutation. Define the
authorized writer prefix/frontier at removal and test adversarial delivery orders.

### H7. Strong read revocation is described but not executable

PLAN outlines migration to a new Autobase epoch (`PLAN.md:303-315`), exposes
`workspace.rotate` in the logical API (`PLAN.md:528-537`), lists it as a deferred
event (`PLAN.md:362-368`), and makes implementation conditional in M5
(`PLAN.md:725-734`). It does not specify retained-member capability delivery,
cutover frontier, authentication into the new base, concurrent writes,
retry/rollback, old-history mounting, or how a revoked holder is excluded.

**Recommendation:** either state that v1 has no future-read revocation and remove
rotation from the v1 API, or specify and test the complete rotation state machine
before real private data is accepted.

### H8. M3's multiwriter/convergence exit is not covered

M3 requires three peers concurrently sending and converging
(`PLAN.md:694-708`). The broader test plan adds partitions, concurrent removal,
delayed delivery, restart during view application, and reopen/catch-up from local
state (`PLAN.md:760-777`). Current convergence tests are pair-only
(`packages/peer-core/test/workspace.test.js:110-134`;
`packages/peer-core/test/swarm.test.js:57-103`), and restart coverage is a single
owner under graceful shutdown (`packages/peer-core/test/workspace.test.js:222-250`).

The convergence helper compares `base.hash()`, while PLAN requires peers to
produce the same workspace state and materialized view hash. The repository does
not define a separate canonical application-view digest
(`packages/testkit/index.js:46-55`; `PLAN.md:705-707,773-777`).

**Recommendation:** add three-plus independent writers, real partitions,
reordering/delay, every-role restart, forced termination during apply, concurrent
removal, and a specified canonical view digest. Compare both log/system state and
materialized application state.

### H9. Admin is exposed before its stated authorization gate

PLAN says Admin and Reader should remain gated until tested before UI exposure
(`PLAN.md:163-169`). Despite the same role remaining untested, CLI and agent
both accept `admin`
(`apps/cli/bin.mjs:17-20,118-127`; `apps/agent/bin.mjs:19,105-121`), but the role
tests cover Reader and the owner/writer path, not an admin managing or racing
membership (`packages/peer-core/test/workspace.test.js:136-154`).

The candidate also chooses and signs the requested role; there is no inviter
policy binding or owner-side role override. The CLI displays the role before
`--yes`, which reduces but does not remove the footgun
(`apps/cli/bin.mjs:230-249`).

**Recommendation:** hide Admin until its authority matrix is adversarially tested,
and bind the maximum offered role to the invite/approval policy rather than only
to candidate input.

### H10. The public-bootstrap handoff is inconsistent across tools and apps

The multi-device helper correctly maps the literal `public` to an undefined
bootstrap override (`tools/multi-device/peer.mjs:47-51`). The guide recommends
using `--bootstrap public` with the real apps (`docs/multi-device-testing.md:129-137`),
but CLI and agent split it into `['public']` and pass it through
(`apps/cli/bin.mjs:97-100`; `apps/agent/bin.mjs:35-37`).

**Observed:** the real CLI exits with `Bootstrap node format is host:port`.

**Recommendation:** share one bootstrap parser across every shell, test default,
`public`, and private lists, and correct the guide until the apps support the
literal.

### H11. Advertised MVP event types are placeholders, not protocol support

`EVENT` includes invite create/revoke and profile set
(`packages/protocol/index.js:9-17`), but `PAYLOAD_CODECS` supports only genesis,
channel, member add/remove, and message add
(`packages/protocol/index.js:348-359`). `encodeEvent` therefore rejects the
advertised constants as unknown. There are no apply branches or view operations
for them (`packages/peer-core/src/workspace.js:45-65`).

**Recommendation:** do not reserve public constants without normative payloads
and behavior. Implement them with fixtures, or remove them from the supported v1
surface and mark their numeric tags reserved in the wire specification.

### H12. “Sent” and “durable” have no acknowledgment level

The agent emits `sent` after `_append`, which appends and updates the local base
(`apps/agent/bin.mjs:148-160`; `packages/peer-core/src/workspace.js:281-291`). The
contract does not distinguish validated, locally appended, locally materialized,
fsynced, replicated to one peer, stable/indexed, or delivered to a target. CLI's
fixed linger windows similarly do not prove replication or delivery
(`apps/cli/bin.mjs:155-163,281-295`).

This ambiguity already produces false success. Any writable member can call
`addMember`; that method appends without prechecking Admin authority, while the
deterministic apply kernel rejects member additions from non-Admins
(`packages/peer-core/src/workspace.js:123-125,308-328`). The CLI nevertheless
prints `admitted` after append (`apps/cli/bin.mjs:244-249`). Duplicate or
conflicting additions have the same append-versus-applied ambiguity.

**Recommendation:** name and expose acknowledgment levels, sync/frontier state,
and retry/idempotency behavior. Preauthorize locally where possible, then verify
that authorization events materialized or return an explicit rejected/no-op
result. Test a forced crash immediately after each level the API promises.

### H13. Presentation and terminal safety are missing from the threat model

Messages are Markdown and the desktop renderer is planned later
(`PLAN.md:371-397,710-723`). Any writer can set `kind: system`; neither the schema
nor apply kernel reserves it for trusted principals
(`packages/protocol/index.js:334-346`;
`packages/peer-core/src/workspace.js:176-198`). CLI output writes message text to
the terminal without a control-character policy (`apps/cli/bin.mjs:165-169,299-306`).

There is also a concrete rendering failure: signed records may use any
nonnegative safe-integer timestamp, but CLI display passes that value to
`new Date(...).toISOString()` (`packages/protocol/index.js:466-475,499-516`;
`apps/cli/bin.mjs:165-169`). Values above JavaScript's valid Date range but at
or below `Number.MAX_SAFE_INTEGER` apply successfully and then make `read`
throw `RangeError`.

**Recommendation:** define `system` as either reserved authority or visibly
untrusted metadata. Specify a safe Markdown profile, CSP, raw-HTML policy, remote
resource policy, safe links, bounded timestamps, terminal escape/control
sanitization, and defensive display of every untrusted metadata field. Test the
renderer/terminal boundary before displaying hostile content.

### H14. Resource exhaustion policy is incomplete

Per-record size/count bounds are a good start (`packages/protocol/index.js:24-40`),
but the threat table's “local throttling” response has no implementation or
normative limits (`PLAN.md:803-819`). There are no workspace limits for members,
channels, invitations, event rate, total storage, index growth, or retained
history, and no disk-pressure behavior. An authorized writer can create durable
bandwidth/storage cost before removal.

**Recommendation:** define enforceable local and replicated quotas, disk-full
behavior, retention/compaction policy, abusive-writer diagnostics, and recovery
from partially downloaded or oversized histories.

### H15. Member revocation is not operable from a shipped client

PLAN treats future-write revocation as an MVP capability and exposes
`member.remove` in the logical API (`PLAN.md:25,293-301,541-543`). The core
library has `Workspace.removeMember`, but neither the CLI command surface nor
the agent switch exposes it (`packages/peer-core/src/workspace.js:331-334`;
`apps/cli/bin.mjs:22-36,181-325`; `apps/agent/bin.mjs:105-197`). A user
therefore cannot perform the documented response to a compromised member without
writing a custom library client.

Revocation is also not pushed to an attached agent. Its polling tick emits
`writable` only on a false-to-true transition and has no member-change event
(`apps/agent/bin.mjs:46,75-83`), although PLAN specifies `member.changed`
(`PLAN.md:552-562`). A removed agent learns through a later failed send or
explicit status query.

**Recommendation:** ship an owner/Admin removal flow with full-key or fingerprint
confirmation, verify that the removal materialized, emit authority-loss and
member-change events, and cover revocation end to end from each supported client.

## Medium-priority corrections and omissions

### M1. The genesis root of trust is not normative

PLAN says genesis defines owner and policy but supplies no exact payload and uses
an undefined `verifyGenesis` in pseudocode (`PLAN.md:349-360,427-441`). Code uses
the Autobase key as workspace ID and makes the first accepted genesis author the
owner (`packages/peer-core/src/workspace.js:40-46,81-109`). Document which
bootstrap writer may create genesis, its required causal position, workspace-ID
derivation, supported schema, owner proof, and first-genesis race handling.

### M2. Fingerprint display and verification strength are conflated

Admission relies on out-of-band fingerprints, but `fingerprint` is a 12-character
z-base-32 prefix (`packages/protocol/index.js:616-619`). Define whether this is
only a log abbreviation or the actual security comparison. A real approval UX
should bind workspace, identity, device, writer, and role through a full value,
QR, or explicit short-authentication-string design.

### M3. Addressing identifiers are inconsistent

PLAN examples use `agent:def456`, `m1`, and `job-42`
(`PLAN.md:371-387,569-579`); README targets a raw identity hex
(`README.md:52-57`). Define wildcard semantics and separate grammars for identity
targets, message event IDs, thread IDs, and caller-owned correlation IDs. State
whether nonexistent targets/replies are accepted and how UIs render them.

### M4. Invalid events are silent and undiagnosable

Malformed, incompatible, unauthorized, duplicate, and no-op events are generally
continued or returned without a replicated/local reason
(`packages/peer-core/src/workspace.js:31-68,111-178`). PLAN calls for accepted/
rejected counters and redacted diagnostics (`PLAN.md:851-871`). Add stable local
reason codes, health state, and an opt-in diagnostic bundle without making local
diagnostics influence deterministic apply.

### M5. Read/list APIs have no pagination contract

`listRange` has a limit but no cursor or continuation token
(`packages/peer-core/src/view.js:25-30`), and CLI/agent expose whole arrays or JSON
lines without snapshot consistency (`apps/cli/bin.mjs:299-306`;
`apps/agent/bin.mjs:162-173`). Define forward/backward pagination, snapshot or
frontier semantics, maximum limits, and behavior across reorder.

### M6. Runtime/platform requirements are documentation-only

The multi-device guide says Node 18+ and lists native-prebuild platforms
(`docs/multi-device-testing.md:36-46`), but packages have no `engines`, supported
platform metadata, clean-install matrix, or CI workflow (`package.json:1-19`).
Add explicit supported Node/Bare/Pear versions and automate clean install plus the
full suite on the launch matrix.

### M7. The maintained transitive dependency patch needs a disposition

Fresh same-NAT/LAN connection behavior currently depends on an exact
`hyperdht@6.33.0` patch applied at postinstall (`package.json:11-18`;
`patches/hyperdht+6.33.0.patch:1-14`). Track upstream status, add clean-install and
patch-rebase checks, document why the patch remains safe, and define what happens
when dependency resolution changes.

### M8. Controller/delegation claims have no signed model

PLAN describes controller identities and delegation and schedules their display
in M4 (`PLAN.md:183-191,217-226,710-719`), but neither member binding nor
`member.add` encodes them (`packages/protocol/index.js:198-230,543-608`). Decide
the issuer, subject, workspace scope, capabilities/role, expiry, nonce,
revocation, canonical bytes, and UI trust language now, or defer the feature
wholly so M4 does not mutate the supposedly stabilized schema.

### M9. Acceptance criteria need requirement IDs and fixtures

The acceptance list is readable but not traceable (`PLAN.md:875-889`). Give each
requirement a stable ID, prerequisite, automated/manual owner, exact fixture, and
evidence link. Include negative read access, mixed versions, invite replay,
withheld revoked-writer nodes, crash boundaries, routing isolation, and
subscription resume.

### M10. Secret-bearing arguments leak through normal command invocation

The bearer read capability is accepted as a `--invite` argument by CLI and
multi-device workflows (`apps/cli/bin.mjs:29,56,215-218`;
`tools/multi-device/peer.mjs:14-17,89`). Those same docs correctly describe an
invite as password-equivalent (`README.md:85-89`;
`docs/multi-device-testing.md:113-114`), but command-line arguments can remain
in shell history and may be visible in process listings. `--text` similarly
exposes message plaintext.

Provide secure prompt/stdin/file-descriptor input, redact process examples and
diagnostics, and reserve direct secret arguments for explicitly unsafe
development use.

## Roadmap findings

### R1. The milestone status line materially overstates progress

The status line says `core slice (PLAN milestones 0–3, headless)`
(`README.md:7-9`). It is ambiguous rather than a literal completion claim, but
read naturally it overstates the exit evidence: M1 still lacks generated schemas
and safe secret storage; M2 fails its negative read test and lacks one-time/
revocable invitations; M3 lacks its defining three-peer concurrent convergence
test (`PLAN.md:664-708`).

**Impact:** downstream work may freeze unsafe bytes, build UI around the wrong
local API, or treat security and durability tests as later hardening rather than
prerequisites.

**Required correction:** replace milestone-level prose with a deliverable matrix
using `not started / partial / passed / blocked`, and link each passed exit to a
test or recorded manual artifact. A defensible current label is “headless
two-peer vertical prototype; M1–M3 partial, M2 confidentiality blocked.”

### R2. M0 is circular with M1–M3

M0 already requires invitation, signatures, restart durability, and offline
catch-up (`PLAN.md:651-660`), which are the substance of M1–M3
(`PLAN.md:664-708`). Either call M0 a disposable feasibility spike with explicit
shortcuts, or make it an integration gate after its protocol, admission, and
durability prerequisites.

### R3. The “first commit sequence” conflicts with milestone risk order

The sequence schedules desktop rendering before three-peer/adversarial tests and
before member removal (`PLAN.md:917-932`). That invites UI/API lock-in before the
security kernel and delivery contract are proven. Keep one dependency-ordered
roadmap and move product shells after protocol/admission/convergence gates.

### R4. Compatibility, fuzzing, and crash recovery are scheduled too late

Schema reproducibility, decoder fuzzing, adversarial writers,
interrupted shutdown, and compatibility are placed in M5/M6
(`PLAN.md:725-745`). These are not release polish: they validate the bytes and
authorization decisions created in M1–M3. Move each test family into the
milestone whose claim it validates.

### R5. M5 and M6 have deliverables but no exit checks

M1–M4 provide explicit checks, while M5/M6 do not (`PLAN.md:664-745`). Add
measurable security, recovery, migration, packaging, update/rollback, and
operations exits. “Implemented” should mean evidence exists, not that a bullet
was coded once.

### R6. Release work covers the desktop more than the actual current products

Release planning mentions signed desktop builds and Pear OTA but not packaging,
installation, upgrade, rollback, or service management for CLI and agent
(`PLAN.md:62-69,735-745`). Root automation contains tests and patch application,
but no build, lint/static analysis, package validation, release script, or CI
matrix (`package.json:11-18`).

Add signed/reproducible artifacts for every launch application, SBOM/license and
dependency review, backup/restore and migration rehearsal, disk-full/corruption
tests, performance/resource envelopes, incident/recovery runbooks, and recorded
NAT/restrictive-network evidence.

### R7. Stretch tracks are mixed into the critical path

The webapp and blind peering are useful but do not retire current protocol,
authorization, or delivery risks (`PLAN.md:62-69,710-745`). Keep them as separate
tracks unless availability/browser access is made an explicit launch requirement.
Likewise, decide schema-affecting delegation before schema freeze or defer it
entirely.

## Recommended replacement roadmap

### M0 — Contract and target-runtime gate

Lock the following decisions before more persistent data or UI coupling:

- read-capability timing and invite/approval semantics;
- identity/device cardinality and owner recovery;
- exact replicated wire format and version behavior;
- local API envelope, identifiers, errors, and delivery cursor;
- supported Node/Bare/Pear/platform matrix; and
- whether rotation is required for launch.

**Exit:** checked-in golden protocol fixtures; mixed-version policy fixtures; one
real two-process persistence/replication smoke test under the actual target
runtime; resolved decision records for every item above.

### M1 — Local protocol, crypto, and crash-safe storage

Implement generated bounded codecs, domain-separated signatures, exact genesis,
view-version/migration handling, atomic metadata, keystore abstraction, recovery
export/import, and decoder property/fuzz tests.

**Exit:** cross-runtime golden vectors; tamper/replay/version/downgrade tests;
forced-crash reopen at each acknowledged boundary; no plaintext release secrets.

### M2 — Controlled admission and authority lifecycle

Implement blind pairing, one-time/revocable policy-bound invites, capability
release after approval, tested roles, device add/revoke/rotate, re-admission,
member removal, owner/admin continuity, and a decision on read rotation.

**Exit:** negative read tests plus invite replay/race/expiry tests; direct
malicious-writer and removal-frontier tests; owner/device loss and recovery proof.

### M3 — Multi-peer replication and delivery semantics

Implement three-plus-writer convergence, partition/reorder/delay handling,
offline writes, every-role restart, pagination, stable subscriptions,
backpressure, quotas, and sync/ack status.

**Exit:** deterministic system and canonical-view hashes across processes and
platforms; no-loss >1,000-message/reorder/restart tests; disk/resource envelope
recorded.

### M4 — Versioned local API and product shells

Build one conformance suite first, then bind CLI, agent, desktop worker/IPC, and
renderer to it. Enforce strict command validation, routing policy, presentation
safety, secret boundaries, cancellation, and external-process isolation.

**Exit:** every shell passes the same request/response/error fixtures; correlated
reply/thread flows pass; malformed/oversized commands, slow consumers, agent
death, renderer attacks, and same-profile process ownership are covered.

### M5 — Operational and security qualification

Complete vault integration on every platform, backup/restore, corruption and
disk-full recovery, diagnostics/redaction, abusive-writer tests, dependency-patch
disposition, security review, performance budgets, and migration rehearsals.

**Exit:** documented threat-model review with closed blockers; recovery drills;
diagnostic bundle review; clean install and full suite on the supported matrix.

### M6 — Release qualification

Produce signed/reproducible artifacts for CLI, agent, and desktop; verify
install/update/rollback; prove N/N-1 behavior; execute the NAT/restrictive-network
matrix; and complete release, key, backup, and incident runbooks.

**Exit:** evidence-backed acceptance checklist with no critical/high launch
findings open. Keep webapp and blind peering outside this gate unless explicitly
required for launch.

## Immediate decision queue

Resolve these in order; each answer changes durable bytes or architecture:

1. **Is approval intended to gate reads, or only writes?**
2. **What exact byte-level v1 protocol and compatibility policy will be frozen?**
3. **Is an identity actor-wide or installation-wide?**
4. **How are devices, owners, and the sole indexer recovered or transferred?**
5. **Is strong future-read revocation a launch requirement?**
6. **Which local API is authoritative: PLAN's dotted `command` model or the
   shipped `op` model?**
7. **What do target, message, thread, and correlation identifiers mean?**
8. **What does `sent` acknowledge, and what subscription guarantee is promised?**
9. **Is the release runtime Node, Bare/Pear, or a tested combination?**
10. **Does one long-running daemon own each profile, or must multiple CLI
    processes share it?**

Once these are locked, the replacement milestones above can become executable
rather than interpretive.

## Verification performed for this review

- Read every tracked source, test, package manifest, user-facing document, tool,
  and patch relevant to app/spec/roadmap behavior.
- Ran `npm test`: **32/32 tests and 135/135 assertions passed**.
- Reproduced the same-directory `serve` lock conflict.
- Reproduced the JSONL optional-ID type failure.
- Reproduced invalid-role `join` leaving the workspace attached.
- Reproduced `--bootstrap public` failing in the real CLI.
- Cross-checked candidate findings against PLAN requirements and existing tests;
  a suspected duplicate-join/registry-alias issue was tested and **refuted**, so
  it is intentionally not reported above.
