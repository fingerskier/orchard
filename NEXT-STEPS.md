# Orchard: next steps

> **Date:** 2026-07-17
> **Base revision:** `412bfc4` (`main`)
> **Purpose:** turn the findings in [FINDINGS.CODEX.md](./FINDINGS.CODEX.md) into an
> ordered, executable plan. This is a triage, not another audit — the audit is done
> and nothing in it has been addressed yet (the only commit since its base is the
> review document itself).

## Fresh verification (this review)

- **Kernel and protocol tests pass: 27/27** (`packages/protocol` 17 tests,
  `packages/peer-core/test/workspace.test.js` 10 tests).
- **Both hyperswarm-dependent suites time out in a clean containerized Linux
  environment** (Node 22, loopback-only networking): `swarm.test.js` and the CLI
  e2e both stall because server-side connections never complete the handshake —
  hyperdht's NAT analysis reports `firewalled: true` even against a local
  3-node testnet, and client connections retry with `connection timed out`.
  Reproduced with a minimal two-swarm script; **reverting the maintained
  `hyperdht@6.33.0` patch does not change the behavior**, so the patch is not
  the cause — hyperdht's holepunch path itself is sensitive to the host's
  interface configuration. The README claim "no network egress needed" is true
  but insufficient: the suite still requires a network stack shaped like a real
  machine. This directly raises the stakes on FINDINGS M6/M7 (no CI, no
  `engines`, patched transitive dep).
- Spot-checked defects from the review — all still present:
  `replyTo/threadId/correlationId` coerced to Buffers in the agent adapter
  (`apps/agent/bin.mjs:154-156`), no `public` literal handling in the CLI
  bootstrap parser (`apps/cli/bin.mjs:98-99`), no member-removal command in any
  shipped client, and the 1,000-record view page under `follow`
  (`packages/peer-core/src/view.js:25`).

## The one decision that gates everything

**FINDINGS C1 / decision queue #1: does approval gate reads, or only writes?**

> **RESOLVED 2026-07-17: writes only** — option 1 below, recorded in
> [ADR 0001](docs/decisions/0001-reads-are-bearer-capability.md). The invite
> is a bearer read capability by design; rotation becomes the only read
> revocation, which makes decision queue #5 (is rotation required for launch?)
> the next load-bearing decision.

Today the invite *is* the read capability (`packages/peer-core/src/wire.js:8-13`).
Every downstream contract — invite payloads, `member.add` shape, blind-pairing
adoption, rotation requirements, what the README may claim — changes depending on
this answer. Do not freeze wire bytes, build the desktop shell, or invite outside
users before it is answered in writing.

Two defensible answers:

1. **Bearer-read capability is the product model** (Hypercore-native: possession
   of the key = read access, like a git remote URL). Then: say so loudly in
   README/PLAN, rename "invite" to something honest ("workspace key"), drop the
   unimplemented `INVITE_CREATE`/`INVITE_REVOKE` constants from the v1 surface,
   and make epoch rotation the only revocation story.
2. **Approval gates reads** (the PLAN §8 model). Then: adopt blind-pairing,
   disclose the encryption capability only after committed `member.add`, add
   invite records with expiry/one-use/role-binding, and accept that this is a
   multi-week protocol change that must land **before** golden vectors.

Either answer unblocks the rest. Not answering blocks everything.

While deciding #1, also settle decision queue **#3 (identity cardinality)** and
**#6 (authoritative local API: PLAN's dotted `command` model vs the shipped `op`
model)** — all three change durable bytes or every client, and all three are
pure decisions, not code.

## Ordered plan

### Step 1 — Decision records (no code) — **DONE 2026-07-17**

All gating decisions are recorded under `docs/decisions/`:

| # | Decision | ADR |
| --- | --- | --- |
| 1 | Approval gates writes only; reads are a bearer capability | [0001](docs/decisions/0001-reads-are-bearer-capability.md) |
| 5 | Read revocation is not retrofittable; rotation deferred past v1 with a reserved event tag; required before real private data | [0002](docs/decisions/0002-rotation-is-the-only-read-revocation.md) |
| 3 (+v1 slice of 4) | Identities are actor-wide; one active binding per identity per workspace; re-admission after removal must work | [0003](docs/decisions/0003-identity-is-actor-wide.md) |
| 6 | The shipped JSONL `{op}` model is the authoritative local API, to be versioned with a `hello` handshake | [0004](docs/decisions/0004-jsonl-op-model-is-the-local-api.md) |
| 9 | Node ≥ 20 LTS is the v1 runtime; Bare/Pear deferred to the desktop milestone | [0005](docs/decisions/0005-node-lts-is-the-v1-runtime.md) |

Still open from the decision queue (owned by later steps): #2 exact byte-level
freeze (Step 4 *is* that decision), #7 identifier grammars (Step 4), #8
acknowledgment levels and subscription guarantees (Step 6), #10 daemon vs
shared profile (Step 2's H1 fix picks the interim answer; a daemon design may
revisit it).

### Step 2 — Quick-win defect batch (independent of Step 1, start immediately)

All confirmed, all small, all in currently advertised workflows:

| Fix | Finding | Where |
| --- | --- | --- |
| Preserve `replyTo`/`threadId`/`correlationId` as strings through the JSONL adapter; add a non-null e2e case | H2 | `apps/agent/bin.mjs:154-156` |
| Validate `join` fully before any side effect; make failed `join` retryable | H3 | `apps/agent/bin.mjs` |
| Share one bootstrap parser (with `public` literal) across CLI, agent, and tools | H10 | `apps/cli/bin.mjs`, `apps/agent/bin.mjs`, `tools/multi-device/peer.mjs` |
| Add `remove` (member revocation) to the CLI; emit a member-change/authority-loss event to the agent | H15 | `apps/cli/bin.mjs`, `apps/agent/bin.mjs` |
| Verify `admit`/`addMember` materialized in the view before reporting success | H12 | `apps/cli/bin.mjs`, `packages/peer-core/src/workspace.js` |
| Bound accepted timestamps to the valid `Date` range; sanitize control characters in terminal output | H13 | `packages/protocol/index.js`, `apps/cli/bin.mjs` |
| Either document one-process-per-profile as a hard constraint (and fail with a friendly error on lock conflict) or defer to the daemon design — don't leave the README advertising a workflow that crashes | H1 | `apps/cli/bin.mjs`, `README.md` |
| Allow `member.add` to replace an **inactive** member record (re-admission after device loss per ADR 0003), with adversarial tests; active records stay immutable | ADR 0003 | `packages/peer-core/src/workspace.js` |

### Step 3 — CI, engines, and honest status (independent, start immediately)

- Add `engines` to every package; add a GitHub Actions workflow running clean
  install + full suite on the supported matrix (FINDINGS M6). **Caveat from this
  review:** expect the swarm suites to be environment-sensitive; if hosted
  runners reproduce the handshake stall, split the suite into
  `test:unit` (kernel/protocol — must always pass) and `test:net` (swarm/e2e —
  required on qualified runners), rather than letting the whole suite flake.
- Add a patch-disposition note for `hyperdht@6.33.0` (upstream issue link,
  rebase check) per FINDINGS M7.
- Replace the README "milestones 0–3" status line with the deliverable-matrix
  wording from FINDINGS R1 ("headless two-peer vertical prototype; M1–M3
  partial, M2 confidentiality blocked"). Cheap, prevents downstream
  overcommitment.

### Step 4 — Freeze the wire contract (after Step 1)

FINDINGS C3 + C2: publish the normative byte-level spec (tag registry, field
order, signature domain, rejection rules, genesis invariants), check in golden
encode/decode/sign/verify vectors, and define version/unknown-event behavior
(quarantine + upgrade interrupt instead of silent skip in
`packages/peer-core/src/workspace.js:31-36`). The `INVITE_*` constants are
already removed (ADR 0001; tags 6-7 reserved) — `PROFILE_SET` remains the last
H11 placeholder to implement or drop. This is the last moment these bytes are
cheap to change.

### Step 5 — Bearer-model hardening (C1 as resolved) and crash-safe secrets (C5)

With ADR 0001 in force, the admission work shrinks to: tests per the ADR's
consequence #5 (non-holder cannot decrypt/replicate; holder without an
admitted writer cannot produce accepted events; removed member's later events
rejected), secure invite input (FINDINGS M10 — the invite is now permanently
password-equivalent, so it must stop appearing in argv), and the rotation
decision (#5). In the same milestone: atomic metadata writes (temp file +
rename), restrictive file modes, and a keystore abstraction boundary — even if
the vault backend comes later.

### Step 6 — Delivery semantics (C4) and multi-writer convergence (H8)

Stable cursor for `follow` (event-id/frontier based, not array length),
pagination beyond 1,000, resume across restart, reorder notification; then the
three-plus-writer, partition, and crash-during-apply convergence tests with a
canonical view digest.

### Step 7 — Only then, shells

Desktop UI, strict adapter validation, routing policy (H4's versioned local API
conformance suite binds CLI + agent + desktop to one contract). Building the
desktop before Steps 4–6 locks UI onto bytes and semantics that are still
wrong — this is FINDINGS R3's warning.

## What NOT to do next

- **Don't start the desktop or webapp shell.** Every unresolved contract above
  becomes an IPC surface the moment a renderer depends on it.
- **Don't invite real users or real private data.** The invite is a bearer read
  key, secrets are plaintext JSON with non-atomic writes, and there is no
  operable revocation from any shipped client.
- **Don't add blind peering or availability work.** It retires none of the open
  risks (FINDINGS R7).
- **Don't write another review.** The findings base is current and verified;
  the deficit is decisions and fixes, not analysis.
