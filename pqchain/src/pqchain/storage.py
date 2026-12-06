"""SQLite WAL-backed durable chain, mempool and account state."""
import json, sqlite3, time
from pathlib import Path
from contextlib import contextmanager
from .encoding import canonical_json
from .hashing import digest

SCHEMA="""
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS blocks(height INTEGER PRIMARY KEY, block_hash TEXT UNIQUE NOT NULL, parent_hash TEXT NOT NULL, timestamp INTEGER NOT NULL, proposer TEXT NOT NULL, tx_root TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS transactions(txid TEXT PRIMARY KEY, block_height INTEGER, sender TEXT NOT NULL, nonce INTEGER NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, UNIQUE(sender,nonce));
CREATE INDEX IF NOT EXISTS tx_status_idx ON transactions(status);
CREATE TABLE IF NOT EXISTS accounts(address TEXT PRIMARY KEY,balance INTEGER NOT NULL CHECK(balance>=0),nonce INTEGER NOT NULL CHECK(nonce>=0));
CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
"""
class ChainDB:
 def __init__(self,path="pqchain.sqlite3"):
  self.path=str(path); self.conn=sqlite3.connect(self.path,check_same_thread=False,isolation_level=None); self.conn.row_factory=sqlite3.Row; self.conn.executescript(SCHEMA)
  self.conn.execute("INSERT OR IGNORE INTO metadata VALUES('schema_version','1')")
 @contextmanager
 def transaction(self):
  self.conn.execute("BEGIN IMMEDIATE")
  try: yield self.conn; self.conn.execute("COMMIT")
  except Exception: self.conn.execute("ROLLBACK"); raise
 def bind_chain_id(self, chain_id):
  if not isinstance(chain_id,str) or not chain_id or len(chain_id)>128: raise ValueError("invalid chain id")
  row=self.conn.execute("SELECT value FROM metadata WHERE key='chain_id'").fetchone()
  if row and row[0]!=chain_id: raise ValueError("database is already bound to a different chain id")
  self.conn.execute("INSERT OR IGNORE INTO metadata VALUES('chain_id',?)",(chain_id,))
 def height(self): return self.conn.execute("SELECT COALESCE(MAX(height),-1) FROM blocks").fetchone()[0]
 def tip(self):
  r=self.conn.execute("SELECT block_hash FROM blocks ORDER BY height DESC LIMIT 1").fetchone(); return r[0] if r else "0"*64
 def account(self,address):
  r=self.conn.execute("SELECT balance,nonce FROM accounts WHERE address=?",(address,)).fetchone(); return dict(r) if r else {"balance":0,"nonce":0}
 def add_genesis(self,allocations):
  if self.height()>=0: return
  with self.transaction() as c:
   for a,b in allocations.items():
    if not isinstance(b,int) or b<0: raise ValueError("invalid genesis balance")
    c.execute("INSERT INTO accounts VALUES(?,?,0)",(a,b))
   from .merkle import merkle_root
   payload={"height":0,"parent_hash":"0"*64,"timestamp":0,"proposer":"genesis","tx_root":merkle_root([]).hex(),"transactions":[],"state_updates":[[a,b,0] for a,b in sorted(allocations.items())]}
   h=digest("pqchain/block/v1",canonical_json(payload)).hex(); body=canonical_json({**payload,"hash":h}).decode()
   c.execute("INSERT INTO blocks VALUES(0,?,?,?,?,?,?)",(h,"0"*64,0,"genesis",payload["tx_root"],body))
 def add_block(self,block):
  from .merkle import merkle_root
  from .transaction import Transaction
  payload={k:v for k,v in block.items() if k!="hash"}
  if digest("pqchain/block/v1",canonical_json(payload)).hex()!=block.get("hash"):
   raise ValueError("invalid block hash")
  if merkle_root([canonical_json(t) for t in block.get("transactions",[])]).hex()!=block.get("tx_root"):
   raise ValueError("invalid transaction Merkle root")
  tx_objects=[]
  chain_row=self.conn.execute("SELECT value FROM metadata WHERE key='chain_id'").fetchone()
  expected_chain=chain_row[0] if chain_row else None
  for item in block.get("transactions",[]):
   raw=dict(item); txid=raw.pop("txid",None); tx=Transaction.from_dict(raw)
   if (expected_chain is not None and tx.chain_id!=expected_chain) or txid!=tx.transaction_id() or not tx.verify_signature(): raise ValueError("invalid transaction in block")
   if tx.expires_at < int(block.get("timestamp", -1)): raise ValueError("expired transaction in block")
   tx_objects.append(tx)
  with self.transaction() as c:
   expected=c.execute("SELECT COALESCE(MAX(height),-1)+1 FROM blocks").fetchone()[0]
   tip=c.execute("SELECT block_hash FROM blocks ORDER BY height DESC LIMIT 1").fetchone()
   if expected==0: raise ValueError("genesis must be initialized first")
   if block["height"]!=expected or block["parent_hash"]!=(tip[0] if tip else "0"*64): raise ValueError("invalid block height or parent")
   # Recompute every state transition from the canonical pre-block state.
   # Never trust proposer-supplied state_updates.
   updates={}
   for tx in tx_objects:
    sender=updates.get(tx.sender)
    if sender is None:
     r=c.execute("SELECT balance,nonce FROM accounts WHERE address=?",(tx.sender,)).fetchone()
     sender=dict(r) if r else {"balance":0,"nonce":0}
    receiver=updates.get(tx.recipient)
    if receiver is None:
     r=c.execute("SELECT balance,nonce FROM accounts WHERE address=?",(tx.recipient,)).fetchone()
     receiver=dict(r) if r else {"balance":0,"nonce":0}
    if tx.nonce != sender["nonce"]: raise ValueError("block contains invalid or replayed nonce")
    if sender["balance"] < tx.amount: raise ValueError("block contains overspending transaction")
    if tx.sender == tx.recipient: raise ValueError("self transfer is not supported")
    if receiver["balance"] > 2**63-1-tx.amount: raise ValueError("recipient balance overflow")
    sender={"balance":sender["balance"]-tx.amount,"nonce":sender["nonce"]+1}
    receiver={"balance":receiver["balance"]+tx.amount,"nonce":receiver["nonce"]}
    updates[tx.sender]=sender; updates[tx.recipient]=receiver
   expected_updates=[[a,v["balance"],v["nonce"]] for a,v in sorted(updates.items())]
   if block.get("state_updates") != expected_updates: raise ValueError("block state transition does not match transactions")
   for tx in block["transactions"]:
    txid=tx["txid"]; body=canonical_json(tx).decode()
    cur=c.execute("UPDATE transactions SET block_height=?,body=?,status='confirmed' WHERE txid=? AND status='pending'",(expected,body,txid))
    if cur.rowcount==0: c.execute("INSERT INTO transactions VALUES(?,?,?,?,?,'confirmed')",(txid,expected,tx["sender"],tx["nonce"],body))
   for a,b,n in expected_updates: c.execute("INSERT INTO accounts VALUES(?,?,?) ON CONFLICT(address) DO UPDATE SET balance=excluded.balance,nonce=excluded.nonce",(a,b,n))
   c.execute("INSERT INTO blocks VALUES(?,?,?,?,?,?,?)",(expected,block["hash"],block["parent_hash"],block["timestamp"],block["proposer"],block["tx_root"],canonical_json(block).decode()))
 def put_mempool(self,tx):
  self.conn.execute("INSERT INTO transactions VALUES(?,NULL,?,?,?,'pending')",(tx.transaction_id(),tx.sender,tx.nonce,canonical_json(tx.to_dict()).decode()))
 def pending(self,limit=1000):
  return [json.loads(r[0]) for r in self.conn.execute("SELECT body FROM transactions WHERE status='pending' ORDER BY rowid LIMIT ?",(limit,))]
 def block(self,height):
  r=self.conn.execute("SELECT body FROM blocks WHERE height=?",(height,)).fetchone(); return json.loads(r[0]) if r else None
 def close(self): self.conn.close()

 def verify_integrity(self):
  """Check stored block linkage, block hashes and transaction Merkle roots."""
  from .merkle import merkle_root
  previous="0"*64; checked=0
  rows=self.conn.execute("SELECT height,block_hash,parent_hash,body FROM blocks ORDER BY height").fetchall()
  for expected,row in enumerate(rows):
   b=json.loads(row["body"])
   if row["height"]!=expected or row["parent_hash"]!=previous or b.get("parent_hash")!=previous: return {"valid":False,"height":expected,"reason":"height or parent mismatch"}
   payload={k:v for k,v in b.items() if k!="hash"}
   calculated=digest("pqchain/block/v1",canonical_json(payload)).hex()
   if calculated!=row["block_hash"] or b.get("hash")!=calculated: return {"valid":False,"height":expected,"reason":"block hash mismatch"}
   root=merkle_root([canonical_json(t) for t in b.get("transactions",[])]).hex()
   if root!=b.get("tx_root"): return {"valid":False,"height":expected,"reason":"transaction root mismatch"}
   from .transaction import Transaction
   chain_row=self.conn.execute("SELECT value FROM metadata WHERE key='chain_id'").fetchone()
   chain_id=chain_row[0] if chain_row else None
   for item in b.get("transactions",[]):
    raw=dict(item); txid=raw.pop("txid",None)
    try: tx=Transaction.from_dict(raw)
    except Exception: return {"valid":False,"height":expected,"reason":"malformed transaction"}
    if (chain_id is not None and tx.chain_id!=chain_id) or txid!=tx.transaction_id() or not tx.verify_signature():
     return {"valid":False,"height":expected,"reason":"invalid transaction signature or chain id"}
   previous=calculated; checked+=1
  return {"valid":True,"blocks_checked":checked,"tip":previous}
