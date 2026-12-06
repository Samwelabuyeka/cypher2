# PQChain 0.4.0 — implementation review and residual risks

## New controls implemented

1. Weighted validator set with duplicate-ID rejection, bounded powers and strict `> 2/3` quorum.
2. PQ-signed votes bound to chain ID, height, round, step, block hash and validator identity.
3. Quorum certificates verify every signature, signer uniqueness, validator-set hash and aggregate voting power.
4. Round state records equivocations and applies lock/valid-round checks. A higher-round unlock requires an actual verified prevote QC; an integer-only valid-round claim is not accepted.
5. Durable vote journal refuses a conflicting vote for the same `(height, round, step, validator)` before broadcast.
6. Durable consensus lock/round state survives process restart; a mismatched persisted height fails closed.
7. Finalized import requires a verified precommit QC for the exact block hash and height, active proposer membership, correct chain IDs, valid transaction signatures and non-expired transactions.
8. Peer messages have chain binding, bounded payloads, timestamps, PQ signatures, sequence numbers, persistent replay protection and bounded length-prefixed frames. Peer TLS context requires TLS 1.3 and client certificates. Authenticated proposal/vote/status RPC handlers connect these messages to the validator-node state machine.
9. State snapshot signatures commit the balances/nonces state root, chain, height, block hash and validator-set hash. Altered state cannot reuse the old certificate.
10. Cross-shard journal transitions are SQLite durable, idempotent and proof-gated; abort requires timeout and a caller-verified abort proof.
11. Database files are bound to one chain ID to prevent accidental reuse across networks.

## Known limitations — do not deploy as mainnet

- The BFT state machine is a reference implementation, not an independently verified consensus protocol. Liveness, timeout certificates, proposer equivocation, round synchronization, validator churn and crash recovery across all message orderings need formal specification and model checking.
- Durable anti-double-sign state is essential and must be on reliable, backed-up storage. Operators must never restore an old validator database snapshot and resume signing without a safe key-rotation/recovery ceremony.
- The validator node orchestration is not yet a complete distributed daemon. Peer RPC handlers, block proposal transport, consensus event loop, finality persistence, state sync and database commit need an integrated supervisor and failure recovery policy.
- The P2P server is a bounded authenticated transport, not a complete peer-discovery/gossip protocol. mTLS certificate-to-validator enrollment and revocation are external configuration requirements.
- `StateSnapshot` verifies a quorum-certified commitment but a production sync client also needs trusted checkpoint bootstrapping, validator-set transition proofs, snapshot chunking, range proofs and disk-space limits.
- Cross-shard escrow journal is not wired to shard ledgers. Callback proof verification is caller supplied. No claim of atomic cross-shard execution is made.
- No HSM, threshold signing, key ceremony, slashing, governance policy, fee market, incentives, Sybil resistance, bridge or economic security model.
- SQLite is a development/test backend, not a horizontally scalable consensus database. No archival/pruned node mode or production data-availability layer.
- No external audit, formal verification, multi-client differential implementation, full fuzz campaign, production key-management review or multi-region chaos/soak test.

## Required pre-mainnet gates

All items in `readiness.REQUIRED_GATES` remain blocked until verifiable evidence is supplied. The gate list is not a self-certification mechanism: audit reports, reproducible test artifacts, independent sign-offs and operational runbooks must be reviewed externally.
