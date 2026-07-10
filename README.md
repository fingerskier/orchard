# Orchard: Pear Peer Messaging Core

> Working design plan for a private, distributed messaging system whose authorized peers may be humans, AI agents, or other services.
>
> **Status:** Proposed MVP architecture  
> **Target stack:** Pear Runtime, Bare, Hyperswarm, Corestore, Autobase, HyperDB, blind-pairing, keet-identity-key  
> **Prepared:** 2026-07-10

## 1. Executive summary

Orchard is a small messaging substrate, not an agent framework.
It gives authorized peers a durable shared conversation log with cryptographic identity, offline operation, peer-to-peer replication, and no required central message server.

Each workspace owns an independent Autobase and encryption capability.
A peer may discover or connect to other nodes, but it can read workspace data only if it has the workspace read capability, and it can write accepted events only if its writer key and identity are active members.

Human and AI peers use the same protocol.
Their difference is descriptive and operational:
- A human peer normally uses an Electron UI or webapp.
- An AI peer normally uses a headless Bare process connected to an external agent runtime over a narrow local adapter.
- Every actor receives its own identity.  An AI agent must not borrow a human owner's identity seed.
- Authorization depends on identity and workspace role, never on whether the actor claims to be human or AI.
