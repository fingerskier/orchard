# ADR 0002: Read revocation cannot be retrofitted; rotation is deferred past v1 with a reserved seam

- **Status:** accepted
- **Date:** 2026-07-17
- **Resolves:** decision queue #5 (is strong future-read revocation required
  for launch?); follows from ADR 0001

## Context

With ADR 0001, the workspace capability is a bearer read key. The obvious
follow-up question: **can read revocation without rotation be retrofitted
later?**

The answer is **no**, and it is worth being precise about why:

1. All history in a workspace is encrypted under one symmetric capability
   shared with every reader. Ciphertext plus key equals plaintext forever; no
   later protocol change can retract knowledge a peer already holds. This is
   information-theoretic, not an implementation gap.
2. Hypercore/Corestore encryption is keyed per core. Excluding a reader from
   *future* messages means future blocks must use a key that reader lacks —
   which means new cores, which *is* epoch rotation. "Key ratcheting" and
   "per-epoch keys" are rotation variants, not alternatives to it.
3. Per-recipient message encryption (MLS-style groups inside the log) would
   avoid whole-log rotation but changes the durable wire bytes, the threat
   model, and the storage layout. That is a v2+ protocol, not a retrofit.

So the only retrofittable form of read revocation is **rotation**, and the
only thing that can be prepared cheaply now is the *seam* rotation needs.

## Decision

1. **v1 launches without read revocation.** Write revocation
   (`member.remove`) is the only operable revocation. Documentation must say,
   wherever removal is described, that a removed member keeps read access
   until rotation exists (README already does, per ADR 0001).
2. **Rotation is committed for the first release that accepts real private
   data** — it is the gate between "prototype among trusted parties" and any
   external or sensitive use, alongside FINDINGS C5 (crash-safe secrets).
3. **Reserve the seam now, in the v1 wire freeze (NEXT-STEPS Step 4):**
   - reserve an event tag for `workspace.rotate` (a signed pointer from the
     old workspace naming the successor workspace id and cutover frontier);
     tag reserved, payload codec deferred;
   - the local capability registry format must be versioned so a workspace
     entry can later carry a successor pointer.
4. **No history copies across epochs** (per PLAN §21: readers can search the
   old, read-only epoch instead).

## Consequences

- Rotation's full state machine (retained-member capability re-delivery,
  concurrent-write cutover, old-epoch mounting) is designed at Step 5/6, not
  now — but it cannot require changing v1 bytes, only adding the reserved
  event.
- The threat-model line hardens: compromise or removal of any reader is a
  permanent disclosure of everything up to rotation. Workspaces holding
  genuinely sensitive data should be small and rotated on membership change.
- If MLS-style per-message encryption is ever wanted, it is a new protocol
  version and a new decision record, not an amendment to this one.
