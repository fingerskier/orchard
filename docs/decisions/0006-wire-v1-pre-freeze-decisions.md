# ADR 0006: Wire v1 pre-freeze decisions

- **Status:** accepted
- **Date:** 2026-07-17
- **Resolves:** decision queue #2 (byte-level freeze — jointly with
  docs/protocol-v1.md) and #7 (identifier grammars); closes the pre-freeze
  items from FINDINGS C3, H13 (`system` kind), M1 (genesis), M3
  (identifiers), M8 (delegation), and the binding-replay gap noted when
  ADR 0003 legalized re-admission.

These are the final breaking changes made before the v1 wire format froze.
Each one either changes signed bytes or acceptance rules; none can be
retrofitted after real logs exist.

## 1. Signature domain separation

Every attestation is made over `domain || bytes`, with distinct domains for
the two signed structures:

- events: `orchard/event/v1\n`
- member bindings: `orchard/member-binding/v1\n`

A proof produced for one context can never verify in the other, whatever the
inner bytes happen to be. Changing a domain string is a protocol break by
definition.

## 2. Single-use member bindings (nonce + issuedAtMs)

The candidate-signed binding gains a random 16-byte `nonce` and an
`issuedAtMs` timestamp, both covered by the signature and carried in the
`member.add` payload. The kernel consumes each nonce deterministically
(replicated `bnonce!` marker): one admission per signed request, ever. This
means re-admission after removal (ADR 0003) always requires fresh candidate
consent — a captured request cannot be replayed by an admin later.
`issuedAtMs` is **advisory**: the admitting human sees the request age before
approving; the kernel never evaluates wall-clock freshness (no clocks in
deterministic apply).

## 3. Identifier grammars (decision queue #7)

| Identifier | Grammar | Meaning |
| --- | --- | --- |
| `eventId` | 16 random bytes (32-char lowercase hex in JSON/view) | idempotency + stable reference |
| `replyTo`, `threadId` | null, or 32-char lowercase hex | reference to an event id; referential existence is NOT validated (the target may not have replicated yet) |
| `correlationId` | null, or 1–64 bytes UTF-8, no C0/C1 control characters | caller-owned opaque token, echoed verbatim |
| `targets[]` | non-empty list of `*` and/or 64-char lowercase hex identity keys, max 16 | routing hints only (PLAN §10.4); never confidentiality |
| `channelId` | `[a-z0-9][a-z0-9-]{0,31}` | unchanged |

The PLAN examples (`agent:def456`, `m1`, `job-42` as a target style) are
superseded: prefixed target forms are rejected in v1 and may be introduced in
a later version if routing classes beyond identity/broadcast are needed.

## 4. `kind: "system"` is reserved authority

Only owner/admin-authored `system` messages are accepted by the kernel.
Clients must still attribute a system message to its authoring member —
"system" is a presentation class, not an anonymous app voice.

## 5. Genesis root of trust

Genesis is accepted only from the Autobase bootstrap core — enforced as
`event.writerKey == workspaceId`, which holds because the workspace id IS the
bootstrap core's key. Combined with first-genesis-wins and dedup, the
workspace record and owner can never be minted by any later writer.
`schemaVersion` must be exactly 1; unknown future values are rejected rather
than being accepted with undefined meaning.

## 6. Tag registry discipline

Tags 6–7 (invites, ADR 0001), 8 (`profile.set`, never implemented), are
retired and never reusable. Tag 9 is reserved for `workspace.rotate`
(ADR 0002). New event types take fresh tags and imply a protocol version
review.

## 7. Delegation/controller identity is deferred wholly (FINDINGS M8)

No controller or delegation fields exist in v1 bindings or `member.add`.
Compact encodings are not field-extensible, so adding them later is a
protocol version bump by design — accepted, because a signed delegation model
(issuer, scope, expiry, revocation) deserves its own design rather than a
placeholder field.

## Consequences

- The binding-request JSON transport is v2 (`orchardBindingRequest: 2`);
  v1 requests are rejected outright.
- Any pre-existing prototype workspaces are invalidated by these changes —
  acceptable now, the point of doing this before the freeze.
- The byte-level layout these decisions produce is normatively specified in
  [docs/protocol-v1.md](../protocol-v1.md) and pinned by golden vectors in
  `packages/protocol/test/vectors/`; from this point, any change to encoded
  bytes or acceptance rules requires a protocol version bump and a new ADR.
