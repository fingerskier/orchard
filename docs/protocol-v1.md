# Orchard replicated protocol v1 — normative specification

> **Status:** FROZEN as of 2026-07-17 (ADR 0006). Any change to the bytes or
> acceptance rules below requires a protocol version bump and a new ADR.
> The implementation of record is `packages/protocol/index.js` and the apply
> kernel in `packages/peer-core/src/workspace.js`; where prose and golden
> vectors disagree with an implementation, the vectors win
> (`packages/protocol/test/vectors/v1.json`).

This document specifies the **replicated** format: the bytes appended to
Autobase writer cores and the deterministic rules for accepting them. Local
interchange formats (invite string, binding-request JSON, agent JSONL) are
versioned separately and referenced at the end.

## 1. Versioning and compatibility

- Every event carries `version` (envelope field). v1 decoders accept exactly
  `version == 1` and reject anything else with an explicit
  "upgrade required" error.
- `workspace.genesis` carries `schemaVersion`, which versions the *view/state
  semantics*. v1 accepts exactly `1`.
- Unknown event **types** fail decode and are ignored by the kernel
  **without** being marked seen; a peer that later upgrades and rebuilds its
  view from the log will apply them. The materialized view is derived state:
  it MUST always be reconstructible by replaying the log through the kernel.
- Rejected events are ignored silently in replicated state (no poisoning) but
  SHOULD be counted in local diagnostics.
- N/N-1 policy: a v2 implementation MUST read v1 logs in full. v1 writers
  MUST NOT emit anything a conforming v1 reader rejects.

## 2. Encoding primitives

All multi-byte integers are little-endian. The primitives are those of
`compact-encoding@3.3.0`, pinned here normatively:

**uint (varint):**

| value range | encoding |
| --- | --- |
| 0 … 0xFC | 1 byte, the value itself |
| 0xFD … 0xFFFF | `0xFD` + uint16LE |
| 0x10000 … 0xFFFFFFFF | `0xFE` + uint32LE |
| 0x100000000 … 2^53-1 | `0xFF` + uint64LE |

Encoders MUST use the shortest form. (Reference: `8640000000000000` →
`ff 00 00 dc c2 08 b2 1e 00`.)

**string:** `uint` byte-length prefix, then UTF-8 bytes. Empty string → `00`.

**buffer:** `uint` byte-length prefix, then raw bytes. Zero length → `00`.
v1 structures never encode a null buffer.

**array(T):** `uint` element count, then each element encoded as T.

**fixed16 / fixed32:** exactly 16 / 32 raw bytes, no length prefix.

## 3. Signed event envelope

An encoded event is the **unsigned envelope** followed by the **proof**:

| # | field | type | constraints |
| --- | --- | --- | --- |
| 1 | `version` | uint | == 1 |
| 2 | `workspaceId` | fixed32 | the Autobase key of the workspace |
| 3 | `eventId` | fixed16 | random; dedup + reference identity |
| 4 | `type` | uint | registered tag (§6) |
| 5 | `authorIdentity` | fixed32 | keet-identity-key identity public key |
| 6 | `authorDevice` | fixed32 | device public key |
| 7 | `writerKey` | fixed32 | Autobase writer core this event is appended to |
| 8 | `createdAtMs` | uint | 0 … 8 640 000 000 000 000 (max valid JS Date); display metadata only, never ordering or authority |
| 9 | `payload` | buffer | type-specific encoding (§5) |
| 10 | `proof` | buffer | 1 … 2048 bytes, keet-identity-key attestation (§4) |

Total encoded size MUST be ≤ 65 536 bytes (checked on encode and decode).
Decoders MUST validate every constraint above and fail closed, and MUST
reject input with trailing bytes after the proof — an encoded event is
consumed exactly. The same full-consumption rule applies to every payload
(§5) when decoded from its envelope `payload` buffer.

## 4. Signatures and domains

Proofs are `keet-identity-key@3.2.0` data attestations. The attested bytes
are always a **domain prefix concatenated with the structure bytes**:

| structure | domain prefix (ASCII, includes trailing `\n`) | attested bytes |
| --- | --- | --- |
| event | `orchard/event/v1\n` | domain ‖ unsigned envelope (fields 1–9) |
| member binding | `orchard/member-binding/v1\n` | domain ‖ encoded binding (§5.3a) |

Verification MUST require the proof chain to terminate at
`authorIdentity` via `authorDevice` (event) or at
`identityKey` via `deviceKey` (binding), and MUST reject a proof whose
recovered keys differ from the envelope's claims. A proof made under one
domain MUST NOT verify under the other.

**Proof bytes are not canonical.** keet-identity-key attestations embed
signer-local state (a timestamp), so two proofs over identical attested
bytes may differ byte-for-byte. Consumers MUST treat proofs as opaque and
rely only on verification; nothing may key on proof bytes. Event identity is
`eventId`, and the *unsigned* envelope (fields 1–9) is the canonical,
deterministic representation. This is why the golden vectors split into a
byte-compared deterministic section and a verify-only attested section (§9).

## 5. Payloads

### 5.1 `workspace.genesis` (tag 1)

| field | type | constraints |
| --- | --- | --- |
| `schemaVersion` | uint | == 1 |
| `workspaceName` | string | 1 … 64 bytes |
| `displayName` | string | 0 … 64 bytes |
| `actorKind` | uint | 1 human, 2 agent, 3 service |

### 5.2 `channel.create` (tag 2)

| field | type | constraints |
| --- | --- | --- |
| `channelId` | string | `[a-z0-9][a-z0-9-]{0,31}` |
| `name` | string | 1 … 64 bytes |

### 5.3 `member.add` (tag 3)

| field | type | constraints |
| --- | --- | --- |
| `identityKey` | fixed32 | |
| `deviceKey` | fixed32 | |
| `writerKey` | fixed32 | |
| `role` | uint | 2 admin, 3 writer, 4 reader (1 owner is genesis-only) |
| `actorKind` | uint | as §5.1 |
| `displayName` | string | 0 … 64 bytes |
| `bindingNonce` | fixed16 | single-use (§7) |
| `bindingIssuedAtMs` | uint | 0 … MAX_TIMESTAMP; advisory freshness only |
| `bindingProof` | buffer | 1 … 2048 bytes |

**5.3a Member binding (candidate-signed structure).** `bindingProof` attests
(under the member-binding domain) the encoding:

`workspaceId` fixed32 ‖ `identityKey` fixed32 ‖ `deviceKey` fixed32 ‖
`writerKey` fixed32 ‖ `role` uint ‖ `actorKind` uint ‖ `displayName` string ‖
`nonce` fixed16 ‖ `issuedAtMs` uint

where `nonce`/`issuedAtMs` correspond to `bindingNonce`/`bindingIssuedAtMs`.
The binding is workspace-scoped: replaying it into another workspace fails
verification because `workspaceId` is covered.

### 5.4 `member.remove` (tag 4)

| field | type | constraints |
| --- | --- | --- |
| `identityKey` | fixed32 | |
| `reason` | string | 0 … 256 bytes |

### 5.5 `message.add` (tag 5)

| field | type | constraints |
| --- | --- | --- |
| `channelId` | string | channel grammar (§5.2) |
| `kind` | uint | 1 `text`, 2 `system` |
| `mediaType` | string | 1 … 64 bytes |
| `text` | string | 0 … 32 768 bytes |
| `targets` | array(string) | 1 … 16 entries; each `*` or 64-char lowercase hex identity |
| `replyTo` | string | `''` (= null) or 32-char lowercase hex event id |
| `threadId` | string | `''` (= null) or 32-char lowercase hex event id |
| `correlationId` | string | `''` (= null) or 1 … 64 bytes, no C0/C1 control characters |
| `labels` | array(pair) | 0 … 8 pairs; key 1 … 32 bytes, value 0 … 256 bytes; keys **strictly ascending** (code-unit order) — sorted and unique. Decoders MUST reject unsorted or duplicate keys; the raw entry list is validated before any collapse into a map |

A label pair is `key` string ‖ `value` string. On the wire the empty string
represents null for `replyTo`/`threadId`/`correlationId`. `replyTo`/`threadId`
referential existence is NOT validated (the referenced event may not have
replicated yet). `targets` are routing hints, never confidentiality (PLAN
§10.4).

## 6. Event tag registry

| tag | type | status |
| --- | --- | --- |
| 1 | `workspace.genesis` | active |
| 2 | `channel.create` | active |
| 3 | `member.add` | active |
| 4 | `member.remove` | active |
| 5 | `message.add` | active |
| 6 | `invite.create` | retired, never reuse (ADR 0001) |
| 7 | `invite.revoke` | retired, never reuse (ADR 0001) |
| 8 | `profile.set` | retired, never reuse (ADR 0006) |
| 9 | `workspace.rotate` | reserved (ADR 0002), payload unspecified |
| ≥10 | — | unassigned; assignment requires a version review |

## 7. Deterministic acceptance (the apply kernel)

For each node `(value, from.key)` in Autobase apply order, ALL of the
following, in order, or the event is ignored:

1. `value` decodes as a v1 signed envelope and its payload decodes for its
   type (fail-closed on any bound).
2. The proof verifies under the event domain for
   (`authorIdentity`, `authorDevice`).
3. `writerKey == from.key` — a writer signs only for its own core.
4. `workspaceId ==` this workspace's Autobase key.
5. `eventId` not already seen. Seen-marking semantics: `eventId` is marked
   seen after the per-type handler runs, whether or not it changed state.
   Events rejected **before** their type handler (undecodable, unverifiable,
   writer/workspace mismatch, unresolvable author, genesis from a
   non-bootstrap core) are NOT marked seen — a duplicate delivered later, in
   a position where its author resolves, may then apply. Dedup protects
   applied-or-attempted events, not pre-authorization rejections.

Then per type:

- **genesis:** `writerKey == workspaceId` (bootstrap core only — the
  workspace id IS the bootstrap core's key); first genesis wins; creates the
  workspace record, the OWNER member (identity/device/writer of the event),
  and channel `main`.
- **all others:** the author must resolve — `memberByWriter[writerKey]`
  exists, that member is `active`, its bound `writer` equals `writerKey`
  (stale cores rejected after re-admission), and its `identity`/`device`
  equal the envelope's. Then:
  - **channel.create:** author can write; id valid; channel does not exist.
  - **member.add:** author is owner/admin; role is not OWNER; target identity
    has no *active* record (inactive → re-admission, ADR 0003); target
    `writerKey` has NEVER been bound — a writer core is bound at most once,
    ever, including back to the same identity, because re-binding a removed
    member's retained core would retroactively accept events appended (and
    withheld) while removed; `bindingNonce` unconsumed; binding proof
    verifies (§5.3a) with this workspace's id. On success: consume the
    nonce, write the member record (active, fresh device/writer/role), map
    the writer, and `addWriter(writerKey, indexer: false)` for writing roles.
  - **member.remove:** author is owner/admin; target exists, is active, and
    is not OWNER. Marks inactive and removes the writer where removable.
    Ordering between a concurrent message and removal is decided by Autobase
    linearization; read access is unaffected (ADR 0001).
  - **message.add:** author can write; `kind == system` additionally requires
    owner/admin (ADR 0006); channel must exist. Assigns the next view
    sequence number.

Roles: OWNER(1) > ADMIN(2) > WRITER(3) > READER(4). "Can write" = owner,
admin, writer. "Owner/admin" = manage members. The kernel MUST NOT read
clocks, filesystems, networks, or any non-replicated state.

### Membership transitions (summary)

| current state of identity | `member.add` | `member.remove` |
| --- | --- | --- |
| never seen | admit (bind writer, consume nonce) | ignore |
| active | ignore (never rebind) | deactivate, remove writer |
| inactive (removed) | re-admit with fresh binding: new nonce AND a never-before-bound writer core | ignore |
| OWNER | n/a (genesis-only) | ignore (irremovable) |

## 8. Local interchange formats (non-replicated, versioned separately)

- **Invite string:** `orchard:<z32 workspace key>:<z32 encryption key>` — the
  bearer read capability (ADR 0001). Not a protocol object; leaking it leaks
  reads.
- **Binding request JSON:** `orchardBindingRequest: 2` — hex-encoded binding
  fields + nonce + issuedAtMs + proof (`packages/peer-core/src/wire.js`).
  v1 requests (no nonce) are rejected.
- **Agent JSONL:** ADR 0004; to gain a `hello`/apiVersion handshake before
  the desktop shell.

## 9. Golden vectors

`packages/protocol/test/vectors/v1.json` pins this specification in two
sections, both exercised by `test/vectors.test.js` in the unit suite on
every CI run:

- **`deterministic`** — unsigned envelope bytes, payload bytes, and binding
  bytes derived from fixed seeds/ids. Re-derived and **byte-compared** on
  every run: a refactor cannot silently change the durable format.
- **`attested`** — full signed events and proofs captured at generation
  time (proof bytes are not canonical, §4). These MUST always decode and
  verify: a decoder/verifier change cannot silently reject existing
  history. Includes rejection vectors (tampering, cross-workspace replay,
  identity substitution, undomained proofs, oversized events, over-range
  timestamps, unknown tags, wrong version) that MUST keep failing exactly
  as specified.

Regenerate ONLY with a deliberate protocol version bump
(`npm run gen-vectors` in `packages/protocol`), never to make a red build
green.
