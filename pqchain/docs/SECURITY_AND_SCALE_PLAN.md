# Security, consensus and scale gates

## Current implementation status
Working local prototype: PQ signing/verification and KEM primitives via system OpenSSL; encrypted wallet; canonical transaction validation; SQLite WAL; deterministic block/state logic; HTTP API.

## Not implemented / not production-safe
1. Audited Byzantine-fault-tolerant consensus, validator membership, slashing and governance.
2. Authenticated encrypted peer networking, discovery, gossip limits and DoS controls.
3. Distributed data availability, state sync, snapshots and archival/pruned nodes.
4. Sharding, cross-shard atomicity, bridge security and reorg/finality semantics.
5. Hardware-backed key custody, multisig, threshold signing and recovery.
6. Formal verification, independent cryptographic audit, external penetration test.

## Mandatory gates
- NIST ACVP/KAT vectors for every enabled algorithm and pinned provider/build provenance.
- Differential tests across at least two independent PQ implementations.
- Fuzz transaction/parser/wire formats; property tests for state transitions and Merkle proofs.
- Replay, cross-chain replay, nonce races, malformed DER/PEM, signature corruption, expiry, overflow and key-rotation tests.
- Consensus safety/liveness proofs under stated synchrony and Byzantine assumptions; partition/equivocation/validator churn fault injection.
- Reproducible benchmarks: throughput, p50/p95/p99 finality, bytes/tx, CPU/signature, memory, bandwidth, state growth, recovery time and hardware/software configuration.
- Scale testing across increasing validators, regions, transaction sizes and adversarial load.

No claim of unlimited TPS or absolute security is meaningful. Production readiness requires measured limits, explicit trust assumptions and independent review.

## 0.4.0 implementation update

Implemented research/reference components now include weighted PQ-signed BFT votes and quorum certificates, lock/valid-round checks, durable double-sign protection and consensus-state persistence, a certificate-gated importer, PQ-authenticated bounded peer messages with TLS 1.3 mTLS primitives and persistent replay guard, verified block-range/state-checkpoint structures, and a durable cross-shard escrow journal. These are not yet a complete production network. See `SECURITY_REVIEW_0.4.0.md` for exact boundaries and remaining blockers.
