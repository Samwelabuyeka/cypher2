"""Verifiable block-range synchronization and quorum-certified state checkpoints."""
from __future__ import annotations
from dataclasses import dataclass
from .encoding import canonical_json
from .hashing import digest
from .merkle import merkle_root
from .validators import ValidatorSet
from .consensus import QuorumCertificate

class SyncError(ValueError): pass

@dataclass(frozen=True)
class StateSnapshot:
    chain_id:str; height:int; block_hash:str; balances:dict[str,int]; nonces:dict[str,int]
    validator_set_hash:str; certificate:QuorumCertificate

    @property
    def state_root(self):
        rows=[[a,self.balances[a],self.nonces.get(a,0)] for a in sorted(self.balances)]
        return digest("pqchain/state/snapshot/v1",canonical_json(rows)).hex()

    @property
    def checkpoint_hash(self):
        commitment={"chain_id":self.chain_id,"height":self.height,"block_hash":self.block_hash,
                    "state_root":self.state_root,"validator_set_hash":self.validator_set_hash}
        return digest("pqchain/state/checkpoint/v1",canonical_json(commitment)).hex()

    def verify(self, validators:ValidatorSet, chain_id:str):
        if self.chain_id!=chain_id or self.height!=self.certificate.height: return False
        if self.validator_set_hash!=validators.set_hash: return False
        if self.certificate.block_hash!=self.checkpoint_hash or self.certificate.step!="precommit": return False
        if not self.certificate.verify(validators,chain_id): return False
        if any(not isinstance(a,str) or not a or not isinstance(v,int) or isinstance(v,bool) or not 0<=v<2**63 for a,v in self.balances.items()): return False
        if any(a not in self.balances or not isinstance(v,int) or isinstance(v,bool) or not 0<=v<2**63 for a,v in self.nonces.items()): return False
        return True

class BlockRangeVerifier:
    def __init__(self, chain_id:str, trusted_height:int, trusted_hash:str):
        self.chain_id=chain_id; self.height=trusted_height; self.tip=trusted_hash

    def accept(self, block:dict):
        payload={k:v for k,v in block.items() if k!="hash"}
        if not isinstance(block.get("height"),int) or isinstance(block.get("height"),bool) or block.get("height")!=self.height+1 or block.get("parent_hash")!=self.tip:
            raise SyncError("block range has a gap or wrong parent")
        if digest("pqchain/block/v1",canonical_json(payload)).hex()!=block.get("hash"):
            raise SyncError("block hash mismatch")
        root=merkle_root([canonical_json(t) for t in block.get("transactions",[])]).hex()
        if root!=block.get("tx_root"): raise SyncError("transaction root mismatch")
        from .transaction import Transaction
        for item in block.get("transactions",[]):
            raw=dict(item); txid=raw.pop("txid",None); tx=Transaction.from_dict(raw)
            if tx.chain_id!=self.chain_id or txid!=tx.transaction_id() or not tx.verify_signature():
                raise SyncError("invalid or cross-chain transaction in sync range")
        self.height=block["height"]; self.tip=block["hash"]
        return self.height,self.tip

    def accept_range(self, blocks):
        # Validate on a temporary cursor; failure leaves the live sync cursor unchanged.
        trial=BlockRangeVerifier(self.chain_id,self.height,self.tip)
        for block in blocks: trial.accept(block)
        self.height,self.tip=trial.height,trial.tip
        return {"height":self.height,"tip":self.tip}
