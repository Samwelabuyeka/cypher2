# PQChain scale and capacity programme

"Unlimited" scale is not a measurable engineering target. Capacity must be measured against explicit service levels and hardware/network conditions.

## Required benchmark dimensions

- Validator counts: 4, 7, 10, 25, 50, 100, 250, 500.
- Regions: single-region baseline, then multi-region and high-latency paths.
- Transaction profiles: small transfers, maximum-size signed payloads, mixed valid/invalid traffic, burst traffic and adversarial traffic.
- Metrics: sustained TPS, p50/p95/p99 inclusion latency, p50/p95/p99 finality latency, bytes per transaction, CPU per signature, memory per peer, network bytes per validator, state growth, recovery time and disk IOPS.
- Failure cases: 1/3 validator loss, Byzantine equivocation, message reordering, duplication, delayed delivery, partitions, clock skew, disk-full, process crash and stale snapshot restore.

## Architecture stages

1. Establish a measured single-shard baseline with reproducible hardware/software manifests.
2. Add independently operated validator clusters and test consensus liveness/finality under realistic latency.
3. Add data availability and archival/pruned node modes with verifiable snapshots and state-sync proofs.
4. Only after single-shard correctness, specify shard routing, cross-shard commit/refund proofs, timeout/recovery and atomicity; formally verify the state machine before integration.
5. Add horizontal API gateways, bounded mempool admission, backpressure, peer quotas and DDoS protection independently of consensus.
6. Run long-duration, multi-region soak tests and publish complete benchmark artifacts.

## Current status

The included microbenchmark measures local ML-DSA signing, verification and in-process QC assembly only. It is not TPS or distributed finality. SQLite is currently a development/test storage backend. Sharding is a durable protocol journal only; it is not a distributed execution layer. No capacity or global-scale claim is made.
