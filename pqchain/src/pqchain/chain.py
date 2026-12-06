"""Deterministic single-process chain engine for development and testnets only."""
import time
from .transaction import Transaction
from .storage import ChainDB
from .merkle import merkle_root
from .hashing import digest
from .encoding import canonical_json

class ChainError(ValueError): pass
class Chain:
 def __init__(self,db:ChainDB,chain_id="pqchain-dev-1",genesis=None):
  self.db=db; self.chain_id=chain_id; db.bind_chain_id(chain_id)
  if db.height()<0: db.add_genesis(genesis or {})
 def submit(self,tx:Transaction,now=None):
  now=int(time.time()) if now is None else now
  if tx.chain_id!=self.chain_id: raise ChainError("wrong chain id")
  if not tx.verify_signature(): raise ChainError("invalid signature or sender/public-key binding")
  if now>tx.expires_at: raise ChainError("expired transaction")
  acc=self.db.account(tx.sender)
  if tx.nonce!=acc["nonce"]: raise ChainError("incorrect nonce")
  if acc["balance"]<tx.amount: raise ChainError("insufficient funds")
  if tx.sender==tx.recipient: raise ChainError("self transfers are not supported")
  self.db.put_mempool(tx); return tx.transaction_id()
 def produce_dev_block(self,proposer="local-dev",now=None,max_txs=1000):
  """Unsafe single-node block production; NEVER use as production consensus."""
  now=int(time.time()) if now is None else now; txs=[]; updates={}
  for d in self.db.pending(max_txs):
   tx=Transaction.from_dict(d); acc=updates.get(tx.sender,self.db.account(tx.sender))
   if tx.chain_id!=self.chain_id or not tx.verify_signature() or now>tx.expires_at or tx.nonce!=acc["nonce"] or acc["balance"]<tx.amount or tx.sender==tx.recipient: continue
   recv=updates.get(tx.recipient,self.db.account(tx.recipient))
   if recv["balance"]>2**63-1-tx.amount: continue
   acc={"balance":acc["balance"]-tx.amount,"nonce":acc["nonce"]+1}; recv={"balance":recv["balance"]+tx.amount,"nonce":recv["nonce"]}
   updates[tx.sender]=acc; updates[tx.recipient]=recv; txs.append({**d,"txid":tx.transaction_id()})
  parent=self.db.tip(); height=self.db.height()+1; root=merkle_root([canonical_json(t) for t in txs]).hex()
  payload={"height":height,"parent_hash":parent,"timestamp":now,"proposer":proposer,"tx_root":root,"transactions":txs,"state_updates":[[a,v["balance"],v["nonce"]] for a,v in sorted(updates.items())]}
  block_hash=digest("pqchain/block/v1",canonical_json(payload)).hex(); block={**payload,"hash":block_hash}
  self.db.add_block(block); return block
