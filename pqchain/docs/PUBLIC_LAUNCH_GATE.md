# PQChain public launch gate — 0.4.0

## Decision

**Approved scope: controlled research/testnet with known operators, no real value, no custody and explicit experimental labeling.** A public HTTP testnet gateway may be exposed only behind a managed TLS reverse proxy, firewall/WAF, secret manager and rate-limiting layer. The peer listener must use TLS 1.3 mutual authentication and a curated peer allowlist.

**Not approved: permissionless mainnet, real-value transfers, customer funds, public validator enrollment, bridge assets, or claims of production-grade/quantum-proof security.**

## New 0.4.0 protocol work

- Weighted validator sets, PQ-signed BFT votes and >2/3 quorum certificates.
- Round lock and higher-round validity-certificate checks.
- Durable anti-double-sign and consensus-state stores.
- Certificate-gated finalized block import.
- PQ-authenticated peer message format, persistent replay guard, bounded frames and TLS 1.3 mTLS context.
- Verified block range and state snapshot commitment.
- Durable cross-shard escrow journal, explicitly not integrated with shard execution.
- Chain-ID database binding and transaction chain-ID checks.

## Controlled testnet prerequisites

1. Use a dedicated testnet genesis, chain ID, validators and keys; never reuse dev/test secrets.
2. Restrict validators to named operators. Enroll mTLS certificates and PQ public keys out of band; revoke compromised peers immediately.
3. Keep peer and API ports private behind firewalls and reverse proxies. Expose only required endpoints.
4. Store vote journal and consensus lock state on durable, access-controlled volumes; test backup/restore without validator double-sign risk.
5. Use a secret manager for API tokens; never commit private keys, API secrets or TLS keys.
6. Back up and restore databases; verify chain integrity after recovery.
7. Monitor CPU, memory, disk, peer count, rejected messages, signature failures, finality lag, block propagation and database integrity.
8. Publish the experimental status and prohibit real-value use.

## Mainnet blockers

- Formal safety and liveness specification/proof and independent review of consensus.
- Integrated multi-node daemon with crash-safe event loop, timeout certificates, proposer/view-change, finality persistence and fork recovery.
- Multi-implementation differential tests and fuzz/property/model checking.
- Production peer discovery/gossip, peer scoring, Sybil resistance, DoS controls and network partition testing.
- Fully specified and proven state sync, data availability, archival/pruned nodes and validator-set transition proofs.
- Shard state execution, atomic cross-shard protocol and independent proof verification.
- HSM or threshold custody, audited key ceremony, rotation/revocation and disaster recovery.
- Economic security, governance, incentives, fee market, validator accountability and incident response.
- Reproducible builds, signed release provenance, SBOM, vulnerability management and bug bounty.
- Independent cryptographic/protocol/application audits and remediation/re-audit.
- Multi-region sustained load/soak/chaos tests with independent operators.

Local tests and generated code are not substitutes for these external controls.
