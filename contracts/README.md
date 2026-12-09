# CypherCoin (CYPR) — ERC-20 token

A single-file, dependency-free ERC-20 with EIP-2612 permit, a fixed 1,000,000,000
CYPR supply, and burn support. No owner role, no mint function, no proxy, no
upgrade path, no assembly.

| | |
|---|---|
| Name | CypherCoin |
| Symbol | CYPR |
| Decimals | 18 |
| Max supply | 1,000,000,000 (fixed at deploy, never increases) |
| Standard | ERC-20 + EIP-2612 permit |
| Solidity | ^0.8.24 |
| Bytecode | 3,673 bytes |
| Tests | **31/31 passing on a real EVM (Ganache)** |

## ⚠️ The quantum tradeoff — read this before anything else

**This contract is NOT post-quantum.**

Its signatures are secp256k1 ECDSA, the same scheme as Ethereum, Bitcoin and
every exchange-listed token. A cryptographically relevant quantum computer could
forge an ECDSA key and take any balance.

The `pqchain/` package in this repo *is* post-quantum (ML-DSA-65 via OpenSSL 3.5+),
but it is a custom chain that **no exchange will list**. Exchange listing and
post-quantum signatures are, today, mutually exclusive choices for a token that
has to live on an existing chain.

You cannot have both. Pick one:

| Path | Quantum-safe | Exchange-listed | Status |
|---|---|---|---|
| EVM ERC-20 (this contract) | ❌ No | ✅ Yes, in principle | Built, tested, deployable |
| `pqchain/` native chain | ✅ Yes (ML-DSA-65) | ❌ No | Testnet only, 0/12 mainnet gates |

If post-quantum is the property you actually need, the ERC-20 defeats it. This
is documented openly rather than discovered later.

## What is implemented

- `transfer`, `approve`, `transferFrom` with standard semantics
- `permit` — gasless approvals via EIP-712 signature, replay-protected by nonce
- `burn` / `totalBurned` / `circulatingSupply` — supply can only decrease
- `totalSupply` is `immutable`; there is no mint path
- `approve` refuses non-zero → non-zero (approve-race guard); `MaxUint256` still settable
- Custom errors instead of revert strings (cheaper, decodable)
- `DOMAIN_SEPARATOR` recomputed on chain-id change (hard-fork safe)

## What is deliberately absent

No owner, no admin, no pause, no blacklist, no fee-on-transfer, no rebasing, no
mint. Nothing here can be used to freeze a holder or inflate supply. That is a
feature for a transferable token, and it means there is nobody to call if
something goes wrong.

## Build and test

```bash
cd contracts
npm install          # solc, ethers, ganache
npm run compile      # -> build/CypherCoin.json
npm test             # deploys to a real in-process EVM and asserts 31 cases
```

The test suite deploys the compiled bytecode to Ganache and exercises: metadata,
transfers, events, allowance accounting, infinite-allowance behaviour, all revert
paths, burn accounting, permit (success, replay, expiry, wrong signer), EIP-712
domain-separator equality, and the global supply invariant
`sum(balances) + burned == totalSupply`.

## Deploy

```bash
export RPC_URL=https://sepolia.base.org
export DEPLOYER_PRIVATE_KEY=0x...
export SUPPLY_WHOLE=1000000000
npm run compile
node scripts/deploy.js
```

`deploy.js` refuses any chain id that is not a known testnet unless
`ALLOW_MAINNET=1` is set. It prints the gas estimate first, writes
`deployments/<network>.json`, and re-reads `totalSupply`/`symbol`/`name`/
`balanceOf(holder)` from the chain to confirm the deployment.

Supported testnets: Ethereum Sepolia (11155111), Base Sepolia (84532),
BSC Testnet (97), Arbitrum Sepolia (421614), Optimism Sepolia (11155420),
Polygon Amoy (80002), Ephemery (39438166).

## Re-verify a deployment independently

```bash
npm run verify-live                        # every record in deployments/
node scripts/verify-live.js deployments/ephemery.json
```

A file in `deployments/` is a *claim* written by our own deploy script, so
reading it back proves nothing. `verify-live.js` ignores every recorded field
except `network`, `contract` and `txHash`, re-fetches them from the live chain,
and reports what is actually there: does the deploy tx exist, is there code at
the address, and does on-chain supply/symbol/name match the record. Anything
that disagrees is reported `FAILED` and the process exits non-zero, so a stale
or fabricated record cannot survive. Records on chains that reset (Ephemery)
report `RESET` rather than `FAILED`, because disappearance there is expected
behaviour, not a lie.

Never trust a deployment record you have not run this against.

## Verify on an explorer

```bash
# Base Sepolia example
forge verify-contract <address> src/CypherCoin.sol:CypherCoin \
  --chain 84532 --constructor-args $(cast abi-encode "c(address,uint256)" <holder> 1000000000)
```

Verification matters: without a verified source, nobody can check that the
deployed bytecode matches this file.
