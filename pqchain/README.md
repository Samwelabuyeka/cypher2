# PQChain — 0.4.0 distributed protocol research build

PQChain is a post-quantum blockchain engineering project. Version 0.4.0 expands the earlier signed-ledger prototype with PQ-signed weighted BFT protocol primitives, validator/node orchestration, mutual-TLS peer transport, durable anti-double-sign and replay journals, certificate-gated block import, verified state checkpoints, and a durable cross-shard escrow journal.

**This is not approved for mainnet, real funds, custody, or unrestricted public validator operation.** The distributed components are a research/reference implementation. They have unit and integration tests, but not a formal safety/liveness proof, independent audit, multi-region adversarial soak test, production-grade peer discovery/gossip, HSM custody, or integrated shard execution.

## What is implemented

- NIST PQ cryptography via OpenSSL 3.5+: ML-DSA, SLH-DSA and ML-KEM; no classical fallback.
- Encrypted local wallet, chain-bound signed transactions and sender/public-key binding.
- Canonical encoding, domain-separated hashes, Merkle trees and SQLite WAL ledger.
- Deterministic state transitions, transaction replay protection and database chain-ID binding.
- Weighted validator sets and strict greater-than-two-thirds quorum arithmetic.
- PQ-signed prevote/precommit votes, quorum certificates, round/lock state machine and weighted proposer selection.
- Durable double-sign prevention and durable validator lock/round state.
- Certificate-gated finalized block importer (separate from explicitly unsafe development block producer).
- Bounded peer frames, PQ-authenticated messages, persistent sequence replay guard and TLS 1.3 mutual-authentication context.
- Sequential block-range verification and quorum-certified state snapshot commitments.
- Durable cross-shard prepare/commit/refund journal with injected proof verification.
- Validator-set epoch transition certificate boundary.
- Authenticated API gateway, testnet container template and fail-closed mainnet readiness report.

## Install and test

```bash
python -m venv .venv
. .venv/bin/activate
pip install -e '.[test]'
pytest
pqchain status
pqchain readiness
```

Requirements: Python 3.11+ and OpenSSL 3.5+ exposing the required NIST PQ algorithms. `pqchain readiness` reports mainnet readiness as **BLOCKED** unless external evidence is supplied; the code does not allow an operator to mark gates passed by default.

## Important protocol boundaries

- ML-KEM is key encapsulation, not a signature algorithm.
- `Chain.produce_dev_block()` is a single-node development utility and is not production consensus.
- `ValidatorNode`, `RoundState`, `PeerServer` and `FinalizedBlockImporter` provide building blocks, not a complete autonomous validator cluster. Round timeout proofs, production proposer scheduling, view-change/liveness behavior, independent implementation, and formal review remain open.
- The peer server requires a TLS context with client-certificate verification and PQ message signatures. Production certificate issuance, peer discovery, Sybil resistance, gossip topology and DoS protections remain deployment responsibilities.
- The cross-shard journal is durable but does not execute shard state transitions or prove global atomicity. It must not be used to move real assets.
- State snapshots are only accepted when their state root is included in a quorum-certified checkpoint commitment. Block sync verifies continuity, transaction IDs, chain IDs and signatures; a production importer must additionally verify finality certificates.

## Security and launch status

See `docs/CONSENSUS_PROTOCOL_DRAFT.md`, `docs/SCALE_AND_CAPACITY_PLAN.md`, `docs/PUBLIC_LAUNCH_GATE.md` and `docs/SECURITY_REVIEW_0.4.0.md`. Current decision: **controlled research/testnet only**. The mainnet readiness command deliberately reports every external gate as missing. Passing the local test suite is not a security audit.
