"""CypherChain genesis ceremony.

Creates a dedicated testnet: chain id, validator keypairs (ML-DSA-65),
weighted validator set, genesis allocation, and a chain config file the
TypeScript bridge reads. Refuses to overwrite an existing genesis.

Usage:
  python scripts/cypher_init.py --chain-id cypher-testnet-1 \
      --validators 4 --data-dir ../runtime/data/cypherchain
"""
from __future__ import annotations
import argparse, json, os, sys, time
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
from pqchain.crypto import generate_keypair, provider_status
from pqchain.hashing import digest
from pqchain.transaction import Transaction
from pqchain.validators import Validator, ValidatorSet
from pqchain.storage import ChainDB
from pqchain.chain import Chain


def address_of(public_key_pem: bytes, chain_id: str) -> str:
    """Sender address = digest('pqchain/address/v1', public_key). Unchanged from the protocol."""
    return digest("pqchain/address/v1", public_key_pem).hex()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--chain-id", default="cypher-testnet-1")
    ap.add_argument("--validators", type=int, default=4)
    ap.add_argument("--algorithm", default="ML-DSA-65")
    ap.add_argument("--data-dir", default="../runtime/data/cypherchain")
    ap.add_argument("--symbol", default="CYPR")
    ap.add_argument("--decimals", type=int, default=8)
    ap.add_argument("--treasury-amount", type=int, default=1_000_000_000_000)
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args()

    status = provider_status()
    if not status.get("available"):
        print("FATAL: no PQ provider. " + str(status.get("reason")), file=sys.stderr)
        return 2
    if a.algorithm not in status.get("algorithms", []):
        print(f"FATAL: {a.algorithm} not available in {status.get('openssl')}", file=sys.stderr)
        return 2

    root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", a.data_dir))
    if os.path.exists(os.path.join(root, "genesis.json")) and not a.force:
        print(f"REFUSED: genesis already exists at {root}/genesis.json (use --force to overwrite)")
        return 3
    os.makedirs(os.path.join(root, "validators"), exist_ok=True)

    t0 = time.time()

    # 1. Treasury key (holds the genesis allocation).
    treasury = generate_keypair(a.algorithm)
    treasury_addr = address_of(treasury.public_key_pem, a.chain_id)

    # 2. Validator keys.
    vkeys = [generate_keypair(a.algorithm) for _ in range(a.validators)]
    validators = []
    for i, k in enumerate(vkeys):
        vid = f"cypher-v{i}"
        # Persist the private key with 0600 permissions.
        vdir = os.path.join(root, "validators", vid)
        os.makedirs(vdir, exist_ok=True)
        kp = os.path.join(vdir, "private.pem")
        with open(kp, "wb") as f:
            f.write(k.private_key_pem)
        os.chmod(kp, 0o600)
        with open(os.path.join(vdir, "public.pem"), "wb") as f:
            f.write(k.public_key_pem)
        validators.append(Validator(vid, a.algorithm, k.public_key_pem, 1))

    vset = ValidatorSet(0, tuple(validators))

    # 3. Ledger + genesis block.
    db_path = os.path.join(root, "node.sqlite3")
    if a.force and os.path.exists(db_path):
        os.remove(db_path)
    db = ChainDB(db_path)
    chain = Chain(db, a.chain_id, genesis={treasury_addr: a.treasury_amount})
    integrity = db.verify_integrity()
    db.close()

    # 4. Config file consumed by the TS bridge.
    cfg = {
        "chain_id": a.chain_id,
        "symbol": a.symbol,
        "decimals": a.decimals,
        "network": "testnet",
        "real_value": False,
        "created_at": int(time.time()),
        "algorithm": a.algorithm,
        "genesis": {
            "height": 0,
            "treasury_address": treasury_addr,
            "treasury_amount": a.treasury_amount,
            "integrity": integrity,
        },
        "validator_set": vset.to_dict(),
        "validator_set_hash": vset.set_hash,
        "validator_count": a.validators,
        "quorum_power": vset.quorum_power,
        "total_power": vset.total_power,
        "db_path": "node.sqlite3",
        "api": {"host": "127.0.0.1", "port": 8545},
        "readiness": {"mainnet_ready": False, "note": "controlled testnet only"},
        "provider": {"openssl": status.get("openssl"), "algorithms": status.get("algorithms")},
    }
    with open(os.path.join(root, "genesis.json"), "w") as f:
        json.dump(cfg, f, indent=2, sort_keys=True)

    # Treasury private key is written separately so it can be moved offline.
    with open(os.path.join(root, "treasury-private.pem"), "wb") as f:
        f.write(treasury.private_key_pem)
    os.chmod(os.path.join(root, "treasury-private.pem"), 0o600)

    print(json.dumps({
        "ok": True,
        "chain_id": a.chain_id,
        "symbol": a.symbol,
        "data_dir": root,
        "treasury_address": treasury_addr,
        "treasury_amount": a.treasury_amount,
        "validator_count": a.validators,
        "quorum": f"{vset.quorum_power}/{vset.total_power}",
        "validator_set_hash": vset.set_hash,
        "genesis_integrity": integrity,
        "elapsed_ms": round((time.time() - t0) * 1000, 1),
        "warning": "TESTNET ONLY - no real value. Mainnet gates: 0/12.",
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
