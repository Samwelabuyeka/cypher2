"""Hardened HTTP gateway for a PQChain development/test node.

Public API mode requires a bearer token. This does NOT make the underlying
single-node ledger a production consensus network or mainnet-safe.
"""
from __future__ import annotations
import os, time
from collections import defaultdict, deque
from threading import Lock
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from .storage import ChainDB
from .chain import Chain, ChainError
from .transaction import Transaction
from .crypto import provider_status

PUBLIC_API = os.getenv("PQCHAIN_PUBLIC_API", "0") == "1"
API_TOKEN = os.getenv("PQCHAIN_API_TOKEN", "")
if PUBLIC_API and len(API_TOKEN) < 32:
    raise RuntimeError("PQCHAIN_PUBLIC_API=1 requires PQCHAIN_API_TOKEN with at least 32 characters")

app=FastAPI(title="PQChain Node API",version="0.4.0",docs_url=None if PUBLIC_API else "/docs",redoc_url=None if PUBLIC_API else "/redoc",openapi_url=None if PUBLIC_API else "/openapi.json")
if PUBLIC_API:
    # Fail closed if the PQ implementation needed to validate transactions is absent.
    status=provider_status()
    required={"ML-DSA-65","ML-KEM-768"}
    if not required.issubset(set(status.get("algorithms", []))):
        raise RuntimeError("Public API mode requires OpenSSL PQ provider with ML-DSA-65 and ML-KEM-768")
db=ChainDB(os.getenv("PQCHAIN_DB","pqchain.sqlite3"))
chain=Chain(db,os.getenv("PQCHAIN_ID","pqchain-dev-1"))

# Per-process admission control. Put this behind a reverse proxy/WAF for a public testnet.
_RATE: dict[str, deque] = defaultdict(deque)
_RATE_LOCK=Lock()
RATE_LIMIT=int(os.getenv("PQCHAIN_RATE_PER_MINUTE","60"))
MAX_BODY=int(os.getenv("PQCHAIN_MAX_BODY_BYTES","131072"))

@app.middleware("http")
async def perimeter(request: Request, call_next):
    if request.url.path != "/health":
        if PUBLIC_API:
            supplied=request.headers.get("authorization", "")
            expected=f"Bearer {API_TOKEN}"
            import hmac
            if not hmac.compare_digest(supplied, expected):
                return JSONResponse(status_code=401,content={"detail":"unauthorized"})
        length=request.headers.get("content-length")
        if request.method in {"POST","PUT","PATCH"} and length is None:
            return JSONResponse(status_code=411,content={"detail":"content-length required"})
        if length is not None and (not length.isdigit() or int(length)>MAX_BODY):
            return JSONResponse(status_code=413,content={"detail":"request too large"})
        peer=request.client.host if request.client else "unknown"
        now=time.monotonic()
        with _RATE_LOCK:
            q=_RATE[peer]
            while q and now-q[0]>60: q.popleft()
            if len(q)>=RATE_LIMIT:
                return JSONResponse(status_code=429,content={"detail":"rate limit exceeded"},headers={"Retry-After":"60"})
            q.append(now)
    return await call_next(request)

class TxIn(BaseModel):
    model_config=ConfigDict(extra="forbid",str_strip_whitespace=True)
    chain_id:str=Field(min_length=1,max_length=128)
    sender:str=Field(min_length=64,max_length=64,pattern=r"^[0-9a-f]{64}$")
    recipient:str=Field(min_length=1,max_length=128)
    amount:int=Field(gt=0,lt=2**63)
    nonce:int=Field(ge=0,lt=2**63)
    expires_at:int=Field(ge=0,lt=2**63)
    algorithm:str=Field(min_length=1,max_length=64)
    public_key:str=Field(min_length=1,max_length=16384)
    signature:str=Field(min_length=1,max_length=100000)

@app.get("/health")
def health():
    # Keep diagnostics minimal; detailed provider inventory is local-operator only.
    return {"status":"ok","height":db.height(),"tip":db.tip()}

@app.get("/v1/accounts/{address}")
def account(address:str):
    if len(address)!=64 or any(c not in "0123456789abcdef" for c in address):
        raise HTTPException(400,"invalid address")
    return {"address":address,**db.account(address)}

@app.get("/v1/blocks/{height}")
def block(height:int):
    if height<0: raise HTTPException(400,"invalid height")
    b=db.block(height)
    if b is None: raise HTTPException(404,"block not found")
    return b

@app.post("/v1/transactions")
def submit(body:TxIn):
    try: return {"txid":chain.submit(Transaction(**body.model_dump()))}
    except (ValueError,ChainError) as e: raise HTTPException(400,str(e))

@app.get("/v1/chain/integrity")
def integrity(): return db.verify_integrity()

@app.get("/v1/chain/blocks")
def blocks(start:int=0,limit:int=100):
    if start<0 or not 1<=limit<=100: raise HTTPException(400,"invalid range; limit must be 1..100")
    return {"blocks":[b for h in range(start,min(start+limit,db.height()+1)) if (b:=db.block(h)) is not None]}
