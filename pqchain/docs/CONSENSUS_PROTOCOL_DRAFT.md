# PQChain weighted BFT protocol draft (0.4.0)

This document describes the implemented reference state machine. It is not a proof of correctness or a final production specification.

## Membership and quorum

A validator set is immutable within an epoch. Each validator has a unique ID, one configured NIST PQ signature algorithm/public key and positive integer voting power. Total voting power is bounded below `2^63`. The commit/prevote quorum is the smallest integer strictly greater than two thirds of total power:

`quorum = floor(2 * total_power / 3) + 1`

The usual weighted-BFT safety argument requires Byzantine voting power to be strictly less than one third, correct key custody, a single canonical validator set per height, and validators to obey the durable no-double-sign rule. A quorum intersection then contains honest voting power. This argument does not by itself prove the implementation correct.

## Vote domain

Every vote signature covers canonical data containing chain ID, height, round, step, block hash (or nil), validator ID and algorithm. Domain separation is `pqchain/consensus/vote/v1`. A quorum certificate additionally binds the validator-set hash and verifies every distinct signer and its voting power.

## Round flow

1. The deterministic weighted proposer for `(height, round)` is selected from sorted validator IDs and their voting power.
2. A proposal is accepted only from that proposer. If the validator is locked on another value, the proposal can be accepted only with a valid higher-round prevote QC for the proposed value.
3. A validator prevotes the proposal unless its lock rule requires nil.
4. A verified greater-than-two-thirds prevote QC establishes a valid value and updates the lock according to round ordering.
5. The validator precommits its locally verified valid value.
6. A greater-than-two-thirds precommit QC finalizes the exact block hash at that height. The finalized importer independently checks block hash, certificate, proposer membership, chain IDs and transaction signatures before applying it to storage.

A durable vote journal must be committed before any vote is broadcast. The lock/round state is persisted and bound to chain ID and validator-set hash. Restoring old validator storage and signing again is unsafe.

## Liveness and open protocol work

This version does not implement a complete timeout/round-change certificate protocol, a production event loop, network-wide proposer accountability, validator churn transition orchestration, or formal crash/recovery semantics. The deterministic proposer schedule is predictable. The reference state machine must not be considered a finished BFT protocol until an independent specification, formal/model-checking work, differential implementation and adversarial network tests are complete.

## Finality and block validity

Finality is not equivalent to block validity. A certificate must certify the exact hash and height; the importer also checks the transaction Merkle root, transaction IDs, PQ signatures, chain IDs, expiry, nonce ordering, balances, overflow and recomputed state transitions. The development block producer remains explicitly single-node and must not be used as consensus.

## Threat assumptions

The draft assumes secure ML-DSA private-key custody, correct OpenSSL/provider behavior, uncompromised validator enrollment, reliable persistent storage, authenticated peer identity, and no more than one third Byzantine voting power. It does not yet solve Sybil attacks, economic capture, compromised hosts, correlated operator failures, censorship, DoS, long partitions, data availability, or compromised governance.
