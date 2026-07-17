# Multi-device testing

How to prove that several **disparate devices** — different machines, operating
systems, and CPU architectures — can discover each other and replicate an
Orchard workspace peer-to-peer. This is the real-hardware counterpart to the
in-process regression test (`packages/peer-core/test/swarm-cross-process.test.js`),
which runs the same race on one host inside CI.

Two small tools under `tools/multi-device/` drive it:

| tool | role |
| --- | --- |
| `bootstrap-cluster.mjs` | (private mode only) a cluster of DHT bootstrap nodes |
| `peer.mjs` | one `owner` (creates + serves a workspace) and one or more `reader`s (join + sync) |

`peer.mjs reader` prints `SYNCED <ms>` on success and exits `0`, or `SYNC-TIMEOUT`
and exits `1` — so it scripts cleanly and gives you the first-sync latency, which
is the number the connection fix in this repo is about.

## Pick a network mode

**Public DHT — simplest, and the right choice for devices on different networks.**
Every device just needs outbound internet. No bootstrap cluster to run: pass the
literal `--bootstrap public`. hyperswarm's public DHT supplies the many nodes its
NAT analysis needs, and holepunches across NATs for you.

**Private DHT — for an offline or single-LAN test with no internet.** One device
runs `bootstrap-cluster.mjs`; every peer points `--bootstrap` at the list it
prints. Use **at least 4 nodes** (the default). A *single* bootstrap node is not
enough: hyperdht classifies a peer's firewall by sampling several distinct
bootstrap nodes (`lib/nat.js` wants ~4 samples and stays `UNKNOWN` below 3), and
without a decision it falls back to a holepunch that half-opens and dies on a
~13 s timeout, retrying forever without ever syncing. Four nodes on one host is
enough.

## Prepare each device

On every device (once):

```sh
# get this repository onto the device, then:
npm install        # postinstall applies patches/ (the hyperdht connection fix)
```

Requirements: **Node >= 20** (the supported runtime, ADR 0005) and a platform with `sodium-native` / `udx-native`
prebuilds (x64, arm64/aarch64, darwin, win32 are all covered).

Gotchas seen in the wild:

- **`npm install` hangs for minutes** on a device whose DNS returns IPv6-only for
  the registry: run it as
  `NODE_OPTIONS=--dns-result-order=ipv4first npm install`.
- **A full-tunnel VPN** (e.g. WireGuard routing `0.0.0.0/1`) breaks UDP
  holepunch and can hide LAN peers. Disable it, or ensure the test subnet is in
  the VPN's local-network bypass, before testing.

## Run it

Worked example below uses a Raspberry Pi 5 at `192.168.1.70` as the owner and a
second machine as a reader; substitute your own address.

### Private DHT (same LAN / offline)

**1 — on one device, start the bootstrap cluster.** Pass the LAN IP the other
devices will use to reach it:

```sh
node tools/multi-device/bootstrap-cluster.mjs --host 192.168.1.70
# [bootstrap] READY — 4 nodes forming one DHT
# [bootstrap] BOOTSTRAP=192.168.1.70:49737,192.168.1.70:49738,192.168.1.70:49739,192.168.1.70:49740
```

Copy that `BOOTSTRAP=` value. Leave it running.

**2 — on the owner device, create and serve a workspace:**

```sh
node tools/multi-device/peer.mjs owner \
  --dir ./owner-data \
  --bootstrap 192.168.1.70:49737,192.168.1.70:49738,192.168.1.70:49739,192.168.1.70:49740 \
  --message "hello from the pi"
# INVITE orchard:...:...
```

Copy the `INVITE`. Leave it running.

**3 — on each reader device, join with that invite:**

```sh
node tools/multi-device/peer.mjs reader \
  --dir ./reader-data \
  --bootstrap 192.168.1.70:49737,192.168.1.70:49738,192.168.1.70:49739,192.168.1.70:49740 \
  --invite orchard:...:...
# [reader ...] connected peer=... remote=192.168.1.70:...
# [reader ...] SYNCED in 485ms — 1 message(s); first: "hello from the pi"
# SYNCED 485
```

Add `--watch` to keep following the channel and print new messages as the owner
sends them (Ctrl-C to stop).

### Public DHT (different networks / internet)

Same three steps, but skip the cluster and use `--bootstrap public` everywhere:

```sh
# owner device
node tools/multi-device/peer.mjs owner  --dir ./owner-data  --bootstrap public --message "hi"
# each reader device
node tools/multi-device/peer.mjs reader --dir ./reader-data --bootstrap public --invite orchard:...:...
```

The invite carries the workspace **read capability** — treat it like a password
and hand it to reader devices over a channel you trust.

## Interpreting the result

- **`SYNCED <ms>`** on every reader → the devices discovered each other and
  replicated the encrypted workspace. First sync is typically well under 3 s;
  a Pi 5 ↔ x64 laptop over LAN measured ~0.5 s.
- **`SYNC-TIMEOUT`** → no usable connection formed. Check, in order:
  1. Private DHT: is `bootstrap-cluster.mjs` running with **>= 4 nodes** and is
     its `--host` address reachable from the reader (`ping`, and UDP not
     firewalled)?
  2. Is a **VPN** on the reader or owner capturing the traffic (see above)?
  3. Are both devices actually on the network you think? Re-check the `--host`
     IP and that the reader can reach those UDP ports.

## What this does and does not cover

This validates the hard part: **cross-device discovery, connection, and
encrypted replication**. It uses the invite (read capability), so it does *not*
exercise the interactive **admission / writable** consent flow (a candidate signs
a binding request; an admin verifies fingerprints and admits). To test that
end-to-end across devices, use the real apps — `apps/agent` (`orchard-agent`) and
`apps/cli` (`orchard`) — following the [README quickstart](../README.md#quickstart-two-machines-or-two-terminals),
substituting `--bootstrap public` or your cluster's list on each command.
