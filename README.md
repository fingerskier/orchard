# Orchard

Private distributed messaging for human and AI peers. No servers: peers replicate an
encrypted, multiwriter event log (Holepunch stack — Autobase/Corestore/Hyperswarm) and
derive channel/member/message state from a deterministic apply kernel.

Full design: [PLAN.md](./PLAN.md), wire format: [docs/protocol-v1.md](docs/protocol-v1.md)
(frozen, pinned by golden vectors), decisions in [docs/decisions/](docs/decisions/),
work queue in [NEXT-STEPS.md](./NEXT-STEPS.md).

Status: **headless two-peer vertical prototype** — a human and an agent can
authenticate, join a workspace, and exchange signed messages in channels, fully
P2P. PLAN milestones M1–M3 are partial (see
[FINDINGS.CODEX.md](./FINDINGS.CODEX.md) for the deliverable-level accounting);
reads are gated by key possession, not approval (ADR 0001), and secrets are
stored in plaintext — do not use for real private data yet.

## Layout

| package | what |
| --- | --- |
| `packages/protocol` | canonical event encoding, identity (keet-identity-key), sign/verify, limits |
| `packages/peer-core` | `Peer` / `Workspace`: Autobase + Hyperbee view, apply kernel, swarm, invites |
| `packages/testkit` | tmp-dir peers, replication + convergence helpers for tests |
| `apps/cli` | `orchard` — human CLI |
| `apps/agent` | `orchard-agent` — JSONL stdio daemon for AI/service peers |

## Quickstart (two machines or two terminals)

Human creates a workspace:

```sh
node apps/cli/bin.mjs init --dir ~/.orchard --workspace-name lab --display "Matt"
# prints workspace id + invite code (invite grants READ access — share securely)
```

Agent joins (its identity is created on first run):

```sh
node apps/agent/bin.mjs --dir ~/.orchard-agent
{"op":"join","invite":"orchard:...","displayName":"build-agent","role":"writer"}
# daemon emits {"event":"binding-request","request":{...}}  → hand to the human
```

Human verifies the fingerprints with the agent out-of-band, then admits:

```sh
node apps/cli/bin.mjs admit --dir ~/.orchard --request '<binding request JSON>' --yes
```

Agent gets `{"event":"writable"}` and can message:

```json
{"op":"send","channel":"main","text":"hello from agent"}
{"op":"follow","channel":"main"}
```

Human reads / replies (targeted); every command goes online for `--linger`
seconds to sync, so no separate daemon is needed:

```sh
node apps/cli/bin.mjs read --dir ~/.orchard --channel main
node apps/cli/bin.mjs send --dir ~/.orchard --channel main --text "ack" --to <agent identity hex>
```

To keep the workspace reachable while you're away, `serve` stays online — but
note **one process per profile**: a running `serve` holds the `--dir` lock, so
stop it (Ctrl+C) before running other commands on the same directory.

To revoke a member's future writes (their read access survives until workspace
rotation exists — see ADR 0001/0002):

```sh
node apps/cli/bin.mjs members --dir ~/.orchard        # full identity keys
node apps/cli/bin.mjs remove --dir ~/.orchard --identity <hex> --reason "decommissioned" --yes
```

Useful everywhere: `--offline`, `--linger <s>` (how long to stay online to sync,
default 5), `--json`, and `--bootstrap`. By default peers use the public DHT, so
two machines on different networks connect with no extra setup. For a private or
offline network, pass `--bootstrap host:port,...` pointing at your own bootstrap
nodes — run **at least four** (a single node can't satisfy hyperdht's NAT analysis
and cross-device connections will hang). See
[Multi-device testing](docs/multi-device-testing.md) for a ready-made cluster and
a step-by-step procedure.

## Agent JSONL ops

`join {invite, displayName, role}` · `open {workspaceId?}` · `status` ·
`send {channel, text, targets?, replyTo?, threadId?, correlationId?, labels?}`
(`replyTo`/`threadId`/`correlationId` are opaque id strings) ·
`read {channel, limit?}` · `follow {channel}` · `create-channel {channel, name?}` ·
`channels` · `members` · `remove {identity, reason?}` (owner/admin only) ·
`close`. Every op may carry `id`; responses echo it.
Unsolicited events: `ready`, `writable`, `writable-lost` (e.g. this peer was
removed), `message` (followed channels), `error`.

## Security model (MVP)

- Every event is signed: identity → device → event bytes (keet-identity-key proof
  chain), bound to workspace + writer core. The apply kernel drops anything that
  fails verification, comes from the wrong core, replays a known eventId, or exceeds
  the author's role (owner > admin > writer > reader).
- Admission is consent-based both ways: the candidate signs a workspace-scoped
  binding (identity/device/writer/role); an admin verifies fingerprints out-of-band
  and appends it. The kernel re-verifies the binding on every peer.
- Read access is a bearer capability, by design
  ([ADR 0001](docs/decisions/0001-reads-are-bearer-capability.md)): the invite code
  IS the workspace read key. Anyone holding it can replicate and decrypt all
  history, past and future — admission approval gates *writes only*. Treat the
  invite like a password; removing a member revokes their future writes, never
  their reads. The only future-read revocation is workspace rotation, which does
  not exist yet.
- MVP caveats (before any real deployment): identity mnemonic + workspace keys sit
  in plaintext JSON under `--dir` (PLAN 7.2 wants an OS keyvault); no key rotation
  yet, so a leaked read capability cannot be revoked.

## Tests

```sh
npm install
npm test          # protocol unit, peer-core kernel + swarm (local DHT), CLI/agent e2e
```

Everything runs against a local hyperdht testnet; no network egress needed.

To exercise the same replication across real, separate devices — different
machines, operating systems, and CPU architectures — see
[Multi-device testing](docs/multi-device-testing.md). It ships a bootstrap-cluster
helper and an `owner`/`reader` peer under `tools/multi-device/`, with a copy-paste
procedure (a Pi 5 ↔ x64 laptop sync measured ~0.5 s).
