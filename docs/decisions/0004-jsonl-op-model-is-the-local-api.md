# ADR 0004: The shipped JSONL `op` model is the authoritative local API

- **Status:** accepted
- **Date:** 2026-07-17
- **Resolves:** decision queue #6 (authoritative local API); addresses
  FINDINGS H4

## Context

PLAN §13 specifies dotted command/event names (`message.send`,
`workspace.join`) in a `{command, body}` envelope. The implementation ships a
different protocol: `{op: "send", ...}` with short, hyphenated names, `id`
echo, and its own event vocabulary (`ready`, `writable`, `message`, `error`).
Both CLI-facing docs and the agent daemon already speak the shipped form; no
code speaks PLAN's form. FINDINGS H4 required picking one before desktop IPC
multiplies the client count.

## Decision

1. **The shipped `{op}` JSONL model is authoritative.** PLAN §13.1-13.3 is
   superseded as a wire shape; it survives as the *capability checklist* (what
   operations must exist). Rewriting working, tested shells to match a
   never-implemented naming scheme buys nothing; the local API is
   process-local and versionable, unlike the replicated bytes.
2. **It becomes a versioned contract before any new client is added.** The
   gaps FINDINGS H4 lists are adopted as requirements on this model, to land
   with Step 7's conformance suite (earlier where cheap):
   - a `hello` handshake carrying `apiVersion` (integer, starts at 1) and
     server capabilities; unknown-version clients get a stable error;
   - stable machine-readable error codes alongside human messages;
   - explicit bounds: maximum line length, unknown-op and unknown-field
     policy (reject, don't ignore);
   - documented delivery semantics for `follow` (per NEXT-STEPS Step 6's
     cursor work) and lifecycle/cancellation rules.
3. **One conformance fixture set, many shells.** CLI, agent daemon, and the
   future desktop worker IPC must pass the same request/response/error
   fixtures. The desktop renderer bridge speaks this same protocol over its
   IPC framing — no third dialect.
4. **Terminology cleanup rides along:** per ADR 0001, user-facing surfaces
   rename `invite` to `workspace key` when the versioned contract lands (a
   breaking rename is what `apiVersion` exists for; v1 may ship an alias).

## Consequences

- PLAN §13 gets a superseded banner pointing here.
- The JSONL section of README remains accurate and becomes the seed of the
  normative local-API document.
- Agent routing policy (PLAN §13.4 — targeted-only delivery by default) is
  unaffected by this ADR and still must be implemented; it attaches to the
  `follow`/subscription contract in Step 6.
