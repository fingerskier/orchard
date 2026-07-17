# ADR 0003: Identities are actor-wide; v1 allows one active binding per identity per workspace

- **Status:** accepted
- **Date:** 2026-07-17
- **Resolves:** decision queue #3 (identity cardinality) and the v1 slice of
  #4 (device/owner recovery); addresses FINDINGS H5

## Context

PLAN promises a portable actor identity across reinstalls and devices with
separate device keys (§2, §7), and `keet-identity-key`'s mnemonic exists
precisely to make one identity recoverable on new hardware. The implemented
kernel, however, stores exactly one device and one writer per identity, treats
any later `member.add` for a known identity as a no-op — including after
removal, because the inactive record still occupies the key — and makes the
owner irremovable (`packages/peer-core/src/workspace.js`, `applyMemberAdd` /
`applyMemberRemove`). FINDINGS H5 required choosing: is an identity the
*actor* or the *installation*?

## Decision

1. **An identity is actor-wide.** One human/agent/service = one mnemonic-backed
   identity, portable across installs. Installation-scoped identities are
   rejected: they would falsify PLAN's portability goal, waste what
   keet-identity-key provides, and make every device swap look like a
   stranger joining.
2. **v1 constraint: at most one *active* binding (device + writer) per
   identity per workspace.** Multi-device concurrency (identity → many
   devices → per-workspace writers) is real design work — device add/revoke
   events, clone detection — and is deferred to a future ADR. The v1 model
   stays what the kernel already enforces, minus one bug-level exception:
3. **Re-admission after removal must work.** The lifecycle for device loss or
   compromise in v1 is: admin appends `member.remove` (old writer loses
   authority) → actor recovers identity from mnemonic on a new device → actor
   submits a fresh binding request → admin appends a new `member.add` with the
   new device/writer keys. The kernel's `applyMemberAdd` must therefore accept
   a `member.add` for an identity whose existing record is **inactive**
   (replacing device/writer/role), while remaining a no-op for an *active*
   record. The one-member-per-writer-core rule is unchanged: a writer key is
   never rebound. This is a small, decision-driven kernel change —
   schedule it with the Step-2 batch, with adversarial tests (removed member
   re-admitted; old writer's withheld events still rejected; active member
   cannot be silently rebound).

   *Clarified 2026-07-17 (PR #1 review):* "never rebound" is strict —
   a writer core is bound at most once, **ever, including back to the same
   identity**. Re-binding a removed member's retained core would
   retroactively accept events they appended and withheld while removed,
   defeating write revocation. Same-device re-admission therefore mints a
   fresh writer core (`Peer.rejoinWorkspace`); autobase pins its default
   local core via bootstrap user data, so the fresh core uses an explicit
   keypair whose seed persists in the workspace registry.
4. **Owner recovery in v1 is the mnemonic, and nothing else.** The owner can
   recover their identity (and thus the sole indexer) on new hardware from
   the mnemonic; note that the owner's *writer core* recovery additionally
   requires their storage or a replica holding it. Losing both mnemonic and
   storage means the workspace is orphaned: no owner transfer, no admin
   promotion to indexer in v1. This limitation must be documented where
   workspace creation is described. Owner transfer / indexer succession is
   deferred to its own ADR before any GA.

## Consequences

- README/PLAN portability claims stay, with the "one active device at a time
  per workspace" qualifier.
- `member.add` semantics change slightly (inactive-record replacement) and
  belong in the wire-freeze spec (Step 4) as normative transition rules —
  this is exactly the FINDINGS H6 transition-table work, now with a decided
  baseline.
- Multi-device, delegation/controller identities (FINDINGS M8), and owner
  transfer each require a future ADR; none may change v1 durable bytes
  without a version bump.
