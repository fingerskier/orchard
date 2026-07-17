# Maintained patch: `hyperdht@6.33.0`

**File:** `patches/hyperdht+6.33.0.patch` — applied by `patch-package` on
`postinstall` (see root `package.json`).

## What it changes and why

`hyperdht`'s server-side holepunch path aborts a connection when NAT analysis
reports "unstable", even while the same-LAN/passive prepunch grace window is
still open. On same-host and same-NAT paths this killed the first fresh
connection and cost a ~13–15 s timeout + retry (fixed together with the
deferred replication-attach in `packages/peer-core/src/peer.js`; commit
`c99f279`). The patch makes the abort respect an open prepunch window —
`h.prepunching` already enforces its own `HANDSHAKE_INITIAL_TIMEOUT`, so no
abort path is lost.

## Disposition (FINDINGS M7)

- **Upstream status:** not yet reported. TODO: file an issue/PR against
  [holepunchto/hyperdht](https://github.com/holepunchto/hyperdht) describing
  the same-NAT first-connection abort; link it here once filed.
- **Drift guard:** `patch-package` exits non-zero when the installed version no
  longer matches the patch, and `npm ci` in CI runs it on every push — a
  version bump of `hyperdht` (direct or transitive) breaks the build until the
  patch is rebased or retired. That failure is intentional; do not
  `--legacy-peer-deps` or skip postinstall around it.
- **Rebase procedure:** on a hyperdht upgrade, re-check whether upstream fixed
  the abort (search `server.js` for the `!p.remoteHolepunching && !stable`
  branch). If fixed, delete the patch. If not, re-apply the one-line condition
  (`!stable && !h.prepunching`) and regenerate with
  `npx patch-package hyperdht`.
- **Known limits:** the patch does not help in environments whose network
  stack breaks hyperdht holepunching entirely (e.g. some loopback-only
  containers — verified 2026-07-17: the swarm suites stall there identically
  with and without the patch). That is an environment constraint, not a patch
  regression; the CI `net` job exists to qualify runners.
