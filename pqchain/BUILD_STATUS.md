# PQChain build status — 0.4.0

## Locally verified in this environment

- Package builds and installs in editable mode using the environment's existing build dependencies.
- `pytest -q`: **42 tests passed**.
- `python -m compileall -q src/pqchain`: passed.
- OpenSSL 3.5.5 reports ML-DSA-44/65/87, ML-KEM-512/768/1024, SLH-DSA-SHA2 and SLH-DSA-SHAKE parameter sets.
- Existing tests cover ML-DSA/SLH-DSA signing, tamper rejection, ML-KEM encapsulation, encrypted wallet, transaction and ledger validation, Merkle proofs, API authentication and database integrity.
- New tests cover weighted quorum arithmetic, signed BFT votes/QCs, round locks, higher-round validity proof, equivocation detection, durable anti-double-sign, persisted consensus locks, four-validator in-process finality simulation, finality-gated import, mTLS message authentication primitives, replay persistence, strict duplicate-key parsing, sync continuity, quorum-committed snapshot roots, durable cross-shard journal and fail-closed launch gates.
- Local four-validator ML-DSA-65 microbenchmark (5 rounds): median signature 8.42 ms, median verification 6.98 ms, median in-process QC assembly+verification 21.24 ms. This is not network TPS, throughput or finality latency.

## Implemented in 0.4.0

- Weighted validator set and >2/3 quorum verification.
- PQ-signed prevote/precommit protocol state machine with lock/valid-round QC checks.
- Weighted proposer selection and validator-node orchestration for controlled simulations.
- Durable anti-double-sign journal and persisted chain/validator-set-bound lock state.
- Finality certificate-gated block import.
- PQ-signed peer messages, TLS 1.3 mutual-authentication context, bounded frame protocol and durable replay sequence journal.
- Sequential block range verifier and state-root-committed snapshot certificates.
- Durable cross-shard prepare/commit/abort journal with proof callbacks.
- Validator-set epoch transition certificate boundary.
- Authenticated peer RPC handlers connecting proposal/vote/status messages to validator-node orchestration.
- Chain ID binding in SQLite metadata and transaction chain-ID enforcement.
- Fail-closed `pqchain readiness` command.

## Public launch decision

**Controlled research/testnet only. Mainnet and real-value use remain blocked.** The consensus state machine is not formally verified or independently audited, and the node/P2P components are not yet a complete production distributed daemon. Cross-shard execution is not integrated with shard ledgers. No external audit, HSM/threshold custody, economic security review, data availability layer, full peer discovery/gossip, multi-region chaos/soak testing, or public bug bounty has been completed.

`pqchain readiness` reports 0/12 external mainnet gates passed. This is deliberate; tests authored by the implementation team cannot certify their own production readiness.
