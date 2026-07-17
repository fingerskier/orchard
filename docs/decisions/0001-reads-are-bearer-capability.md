# ADR 0001: Approval gates writes only; read access is a bearer capability

- **Status:** accepted
- **Date:** 2026-07-17
- **Resolves:** FINDINGS.CODEX.md C1 / decision queue #1; NEXT-STEPS.md Step 1

## Context

The implemented invite is the workspace key plus encryption key
(`packages/peer-core/src/wire.js`): anyone holding it can replicate and decrypt
history immediately, before any approval. PLAN §8 instead described a
blind-pairing flow that discloses the encryption capability only after a
committed `member.add`. The review (C1) required choosing one model before the
wire format, admission flow, or product shells could proceed.

## Decision

**Read access is a bearer capability. Admission approval gates writes only.**

- Possession of the workspace capability (key + encryption key) *is* read
  access, in the Hypercore-native sense — like knowing a git remote URL plus
  its deploy key. There is no per-identity read grant.
- Owner/admin approval of a binding request controls exactly one thing:
  whether an identity's writer core is admitted, and at what role. Rejecting
  or removing a member never revokes their ability to decrypt history they can
  reach.
- The only future-read revocation is **workspace epoch rotation** (PLAN §9.2):
  a new Autobase with a new capability, re-issued to retained members.

## Consequences

1. **Terminology and docs must be honest.** Everything user-facing must
   describe the invite as the workspace read key, never as a request-only
   token. Treat it like a password; sharing it is sharing history. A rename
   from "invite" to "workspace key" in CLI/agent surfaces is recommended and
   deferred to the local-API decision (queue #6).
2. **`invite.create` / `invite.revoke` leave the v1 protocol surface.** There
   is no replicated invite record to create or revoke in this model. Their
   event tags (6, 7) are reserved, never reused.
3. **Rotation is now load-bearing.** Decision queue #5 ("is rotation required
   for launch?") must be answered before real private data is accepted,
   because rotation is the *only* read-revocation mechanism. Until it exists,
   documentation must state that read revocation is impossible.
4. **Blind pairing is optional UX, not a security requirement.** It may later
   reduce accidental capability leakage during joins, but it no longer gates
   any milestone.
5. **Testing shifts.** The M2 "negative read test" from PLAN is replaced by:
   (a) a non-holder cannot decrypt or replicate; (b) a holder without an
   admitted writer cannot produce accepted events; (c) a removed member's
   later events are rejected while their read access is documented as
   retained.

## What this supersedes

- PLAN §8.2's admission sequence step "Confirm bootstrap key and encryption
  capability" after `member.add` — in this model the candidate already holds
  the capability before requesting a binding.
- PLAN §8.4's implication that a leaked invite permits only a join request.
- PLAN §10.2's `invite.create` / `invite.revoke` MVP event types.
