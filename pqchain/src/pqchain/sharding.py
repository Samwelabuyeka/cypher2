"""SQLite-durable cross-shard escrow state machine (experimental protocol).

The journal persists prepare/commit/abort transitions. It does not itself
prove global atomicity: production use requires shard-local consensus proofs,
recovery/reconciliation rules, timeout semantics and formal verification.
"""
from __future__ import annotations
from dataclasses import dataclass
from enum import Enum
import json, sqlite3
from .encoding import canonical_json
from .hashing import digest

class ShardError(ValueError): pass
class TransferStatus(str,Enum): PREPARED="prepared"; COMMITTED="committed"; ABORTED="aborted"

@dataclass(frozen=True)
class CrossShardIntent:
    transfer_id:str; source_shard:int; destination_shard:int; sender:str; recipient:str; amount:int; nonce:int; timeout_height:int
    def __post_init__(self):
        if self.source_shard==self.destination_shard or min(self.source_shard,self.destination_shard)<0: raise ShardError("invalid shard route")
        if any(not isinstance(x,int) or isinstance(x,bool) for x in (self.source_shard,self.destination_shard,self.amount,self.nonce,self.timeout_height)): raise ShardError("transfer numeric fields must be integers")
        if self.amount<=0 or self.amount>=2**63 or self.nonce<0 or self.timeout_height<1: raise ShardError("invalid transfer parameters")
        if not self.sender or not self.recipient: raise ShardError("sender and recipient required")
        if self.transfer_id!=digest("pqchain/xshard/id/v1",canonical_json(self.body())).hex(): raise ShardError("transfer id mismatch")
    def body(self):
        return {"source_shard":self.source_shard,"destination_shard":self.destination_shard,"sender":self.sender,
                "recipient":self.recipient,"amount":self.amount,"nonce":self.nonce,"timeout_height":self.timeout_height}
    @classmethod
    def create(cls, **kwargs):
        tmp={k:v for k,v in kwargs.items() if k!="transfer_id"}
        return cls(transfer_id=digest("pqchain/xshard/id/v1",canonical_json(tmp)).hex(),**tmp)
    def to_dict(self): return {"transfer_id":self.transfer_id,**self.body()}
    @classmethod
    def from_dict(cls,d): return cls(**d)

class CrossShardJournal:
    """Durable, idempotent coordinator journal. Proof validation is injected by shard clients."""
    def __init__(self,path=":memory:"):
        self.conn=sqlite3.connect(str(path),check_same_thread=False,isolation_level=None)
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("CREATE TABLE IF NOT EXISTS xshard(transfer_id TEXT PRIMARY KEY,intent TEXT NOT NULL,status TEXT NOT NULL,escrowed INTEGER NOT NULL,proof TEXT)")
    def _record(self,row):
        if not row:return None
        return {"intent":CrossShardIntent.from_dict(json.loads(row[0])),"status":TransferStatus(row[1]),"escrowed":row[2],"proof":json.loads(row[3]) if row[3] else None}
    def get(self,transfer_id): return self._record(self.conn.execute("SELECT intent,status,escrowed,proof FROM xshard WHERE transfer_id=?",(transfer_id,)).fetchone())
    def prepare(self,intent:CrossShardIntent, *, source_balance:int, current_nonce:int, current_height:int):
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            old=self.conn.execute("SELECT intent,status,escrowed,proof FROM xshard WHERE transfer_id=?",(intent.transfer_id,)).fetchone()
            if old:
                rec=self._record(old)
                if rec["intent"]!=intent: raise ShardError("transfer id collision")
                self.conn.execute("COMMIT"); return rec
            if current_height>=intent.timeout_height: raise ShardError("transfer already expired")
            if intent.nonce!=current_nonce or source_balance<intent.amount: raise ShardError("nonce or balance check failed")
            self.conn.execute("INSERT INTO xshard VALUES(?,?,?, ?,NULL)",(intent.transfer_id,canonical_json(intent.to_dict()).decode(),TransferStatus.PREPARED.value,intent.amount))
            self.conn.execute("COMMIT"); return self.get(intent.transfer_id)
        except Exception:
            self.conn.execute("ROLLBACK"); raise
    def commit(self,transfer_id:str, destination_commit_proof:dict, verify_proof):
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            rec=self.get(transfer_id)
            if not rec: raise ShardError("unknown transfer")
            if rec["status"]==TransferStatus.COMMITTED: self.conn.execute("COMMIT"); return rec
            if rec["status"]!=TransferStatus.PREPARED or not verify_proof(destination_commit_proof,rec["intent"]): raise ShardError("destination finality proof rejected")
            self.conn.execute("UPDATE xshard SET status=?,escrowed=0,proof=? WHERE transfer_id=?",(TransferStatus.COMMITTED.value,canonical_json(destination_commit_proof).decode(),transfer_id))
            self.conn.execute("COMMIT"); return self.get(transfer_id)
        except Exception:
            self.conn.execute("ROLLBACK"); raise
    def abort(self,transfer_id:str, *, current_height:int, source_abort_proof:dict, verify_abort_proof):
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            rec=self.get(transfer_id)
            if not rec: raise ShardError("unknown transfer")
            if rec["status"]==TransferStatus.ABORTED: self.conn.execute("COMMIT"); return rec
            if rec["status"]!=TransferStatus.PREPARED or current_height<rec["intent"].timeout_height: raise ShardError("cannot refund before timeout")
            if not verify_abort_proof(source_abort_proof,rec["intent"]): raise ShardError("abort proof rejected")
            self.conn.execute("UPDATE xshard SET status=?,escrowed=0,proof=? WHERE transfer_id=?",(TransferStatus.ABORTED.value,canonical_json(source_abort_proof).decode(),transfer_id))
            self.conn.execute("COMMIT"); return self.get(transfer_id)
        except Exception:
            self.conn.execute("ROLLBACK"); raise
    def close(self): self.conn.close()
