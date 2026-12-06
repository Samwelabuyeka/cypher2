"""CypherChain node service.

Runs a real PQChain ledger behind a FastAPI gateway, loaded from a genesis
ceremony produced by scripts/cypher_init.py. This is a TESTNET node: no real
value, no custody, and the underlying consensus is a research reference
implementation (see docs/PUBLIC_LAUNCH_GATE.md).

Read paths are public. Write paths (submit, faucet) require a bearer token when
CYPHER_NODE_TOKEN is set; the faucet refuses to run unless CYPHER_FAUCET=1.

  CYPHER_DATA_DIR=../runtime/data/cypherchain \
  CYPHER_NODE_TOKEN=... CYPHER_FAUCET=1 \
  uvicorn cypher_node:app --port 8545
"""
from __future__ import annotations
import base64, json, os, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from pqchain.storage import ChainDB
from pqchain.chain import Chain, ChainError
from pqchain.transaction import Transaction
from pqchain.crypto import provider_status, generate_keypair, sign
from pqchain.hashing import digest
from pqchain.readiness import readiness
from pqchain.validators import ValidatorSet
from pqchain.encoding import canonical_json

DATA_DIR = Path(os.getenv("CYPHER_DATA_DIR", "../runtime/data/cypherchain")).resolve()
GENESIS_PATH = DATA_DIR / "genesis.json"
TOKEN = os.getenv("CYPHER_NODE_TOKEN", "")
FAUCET_ON = os.getenv("CYPHER_FAUCET", "0") == "1"
FAUCET_AMOUNT = int(os.getenv("CYPHER_FAUCET_AMOUNT", "1000000"))

if not GENESIS_PATH.exists():
    raise RuntimeError(f"no genesis at {GENESIS_PATH}; run scripts/cypher_init.py first")

CFG = json.loads(GENESIS_PATH.read_text())
CHAIN_ID = CFG["chain_id"]
SYMBOL = CFG.get("symbol", "CYPR")
DECIMALS = int(CFG.get("decimals", 8))

if CFG.get("network") == "mainnet":
    raise RuntimeError("mainnet genesis is blocked by the launch gate; this build is testnet-only")

db = ChainDB(DATA_DIR / CFG.get("db_path", "node.sqlite3"))
chain = Chain(db, CHAIN_ID)
VSET = ValidatorSet.from_dict(CFG["validator_set"])
TREASURY = CFG["genesis"]["treasury_address"]

app = FastAPI(title="CypherChain Testnet Node", version="0.1.0",
              docs_url="/docs", openapi_url="/openapi.json")


def _auth(request: Request, *, required: bool) -> None:
    if not TOKEN:
        if required:
            raise HTTPException(503, "node token not configured; writes disabled")
        return
    supplied = request.headers.get("authorization", "")
    import hmac
    if not hmac.compare_digest(supplied, f"Bearer {TOKEN}"):
        raise HTTPException(401, "unauthorized")


@app.get("/health")
def health():
    return {"status": "ok", "chain_id": CHAIN_ID, "height": db.height(),
            "tip": db.tip(), "network": CFG.get("network"), "real_value": False}


@app.get("/v1/info")
def info():
    return {
        "chain_id": CHAIN_ID, "symbol": SYMBOL, "decimals": DECIMALS,
        "network": CFG.get("network"), "real_value": False,
        "height": db.height(), "tip": db.tip(),
        "algorithm": CFG.get("algorithm"),
        "validators": {"count": len(VSET.validators), "quorum": f"{VSET.quorum_power}/{VSET.total_power}",
                       "set_hash": VSET.set_hash},
        "provider": {"openssl": provider_status().get("openssl")},
        "faucet_enabled": FAUCET_ON,
        "launch_status": "TESTNET ONLY — mainnet gates 0/12",
    }


@app.get("/v1/readiness")
def readiness_report():
    return readiness({})


@app.get("/v1/validators")
def validators():
    return {"epoch": VSET.epoch, "set_hash": VSET.set_hash,
            "quorum_power": VSET.quorum_power, "total_power": VSET.total_power,
            "validators": [
                {"validator_id": v.validator_id, "algorithm": v.algorithm,
                 "power": v.power,
                 "public_key_sha3": digest("pqchain/validator/key/v1", v.public_key_pem).hex()}
                for v in sorted(VSET.validators, key=lambda x: x.validator_id)
            ]}


@app.get("/v1/accounts/{address}")
def account(address: str):
    if len(address) != 64 or any(c not in "0123456789abcdef" for c in address):
        raise HTTPException(400, "invalid address (expected 64 hex chars)")
    a = db.account(address)
    return {"address": address, "balance": a["balance"], "nonce": a["nonce"],
            "symbol": SYMBOL, "decimals": DECIMALS,
            "display": f"{a['balance'] / (10 ** DECIMALS):.{DECIMALS}f}"}


@app.get("/v1/blocks/{height}")
def block(height: int):
    if height < 0:
        raise HTTPException(400, "invalid height")
    b = db.block(height)
    if b is None:
        raise HTTPException(404, "block not found")
    return b


@app.get("/v1/chain/blocks")
def blocks(start: int = 0, limit: int = 50):
    if start < 0 or not 1 <= limit <= 100:
        raise HTTPException(400, "invalid range; limit must be 1..100")
    out = []
    for h in range(start, min(start + limit, db.height() + 1)):
        b = db.block(h)
        if b is not None:
            out.append(b)
    return {"blocks": out, "height": db.height()}


@app.get("/v1/chain/integrity")
def integrity():
    return db.verify_integrity()


@app.get("/v1/state")
def state_summary():
    rows = db.conn.execute(
        "SELECT address,balance,nonce FROM accounts ORDER BY balance DESC LIMIT 100").fetchall()
    total = db.conn.execute("SELECT COALESCE(SUM(balance),0) FROM accounts").fetchone()[0]
    return {"height": db.height(), "total_supply": total, "symbol": SYMBOL,
            "decimals": DECIMALS, "accounts": [dict(r) for r in rows]}


class TxIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    chain_id: str = Field(min_length=1, max_length=128)
    sender: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")
    recipient: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")
    amount: int = Field(gt=0, lt=2 ** 63)
    nonce: int = Field(ge=0, lt=2 ** 63)
    expires_at: int = Field(ge=0, lt=2 ** 63)
    algorithm: str = Field(min_length=1, max_length=64)
    public_key: str = Field(min_length=1, max_length=16384)
    signature: str = Field(min_length=1, max_length=100000)


@app.post("/v1/transactions")
def submit(body: TxIn, request: Request):
    _auth(request, required=True)
    try:
        tx = Transaction(**body.model_dump())
        txid = chain.submit(tx)
        return {"txid": txid, "accepted": True, "mempool": len(db.pending(1000))}
    except (ValueError, ChainError) as e:
        raise HTTPException(400, str(e))


class FaucetIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    address: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")


@app.post("/v1/faucet")
def faucet(body: FaucetIn, request: Request):
    """Testnet-only drip from the treasury. Never enabled on mainnet."""
    if not FAUCET_ON:
        raise HTTPException(403, "faucet disabled; set CYPHER_FAUCET=1 on a testnet node")
    _auth(request, required=True)
    treasury_sk = (DATA_DIR / "treasury-private.pem").read_bytes()
    acc = db.account(TREASURY)
    if acc["balance"] < FAUCET_AMOUNT:
        raise HTTPException(409, "treasury exhausted")
    unsigned = Transaction(chain_id=CHAIN_ID, sender=TREASURY, recipient=body.address,
                           amount=FAUCET_AMOUNT, nonce=acc["nonce"],
                           expires_at=int(time.time()) + 3600,
                           algorithm=CFG.get("algorithm", "ML-DSA-65"),
                           public_key=(DATA_DIR / "treasury-public.pem").read_text()
                           if (DATA_DIR / "treasury-public.pem").exists() else _treasury_pub())
    tx = unsigned.signed(treasury_sk)
    try:
        txid = chain.submit(tx)
        blk = chain.produce_dev_block(proposer="cypher-faucet")
        return {"txid": txid, "amount": FAUCET_AMOUNT, "height": blk["height"], "block_hash": blk["hash"]}
    except (ValueError, ChainError) as e:
        raise HTTPException(400, str(e))


_PUB_CACHE: str | None = None
def _treasury_pub() -> str:
    global _PUB_CACHE
    if _PUB_CACHE:
        return _PUB_CACHE
    import subprocess, tempfile
    with tempfile.TemporaryDirectory() as td:
        sk = Path(td) / "sk.pem"; sk.write_bytes((DATA_DIR / "treasury-private.pem").read_bytes())
        r = subprocess.run(["openssl", "pkey", "-in", str(sk), "-pubout"], capture_output=True)
        if r.returncode:
            raise HTTPException(500, "cannot derive treasury public key")
        _PUB_CACHE = r.stdout.decode()
    return _PUB_CACHE


@app.post("/v1/dev/mine")
def dev_mine(request: Request):
    """Dev-only single-node block production. Explicitly NOT consensus."""
    _auth(request, required=True)
    if CFG.get("network") == "mainnet":
        raise HTTPException(403, "dev mining is disabled on mainnet")
    blk = chain.produce_dev_block(proposer="cypher-dev-sealer")
    return {"height": blk["height"], "hash": blk["hash"], "txs": len(blk["transactions"]),
            "note": "single-node dev sealing; not BFT consensus"}
