# ADR 0005: Node LTS is the v1 release runtime; Bare/Pear is deferred to the desktop milestone

- **Status:** accepted
- **Date:** 2026-07-17
- **Resolves:** decision queue #9 (release runtime); addresses FINDINGS M6
  and informs the CI matrix (NEXT-STEPS Step 3)

## Context

PLAN targets the Pear/Bare runtime throughout (§5.1, §23), but every line of
shipped code — CLI, agent daemon, tests, multi-device tools — runs on Node
(`node apps/cli/bin.mjs ...`), uses Node APIs directly (`node:fs`,
`node:child_process`, `parseArgs`), and has only ever been verified on Node.
The multi-device guide says "Node 18+" informally; no package declares
`engines`. FINDINGS M6 and decision queue #9 require naming the runtime the
release actually qualifies.

## Decision

1. **v1's supported runtime is Node ≥ 20 LTS** (verify on 20 and 22 in CI;
   22 is what development currently uses). Every package gains an `engines`
   field saying so.
2. **Bare/Pear is not a v1 target and Bare compatibility is not a v1 test
   gate.** It returns at the desktop milestone (Step 7), where PLAN's
   architecture genuinely needs a Bare worker inside Electron/Pear — and gets
   its own ADR then, including whether CLI/agent also migrate.
3. **Don't burn the bridge meanwhile:** `packages/protocol`, `peer-core`, and
   `testkit` keep Node-specific imports at their edges (explicit `node:`
   specifiers, no new Node-only dependencies in core logic paths) so a later
   Bare port is a porting task, not a rewrite. This is a code-review
   guideline, not a CI gate.
4. **CI (Step 3) runs on Linux + macOS + Windows with Node 20/22**, split per
   the NEXT-STEPS Step-3 caveat into always-required unit/kernel tests and
   environment-qualified network tests.

## Consequences

- The hyperdht patch disposition (FINDINGS M7) is evaluated against Node
  prebuilds only for v1.
- Release packaging questions (FINDINGS R6) scope to npm-installable Node
  artifacts for CLI and agent; signed desktop builds and Pear OTA move wholly
  into the desktop milestone.
- If Pear later becomes the primary distribution channel, that ADR must
  re-verify the golden protocol vectors and the full suite under Bare — the
  wire bytes are runtime-independent, the qualification is not.
