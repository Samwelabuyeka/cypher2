"""Only certificate-verified blocks may enter a finalized-node import path."""
from __future__ import annotations
from .consensus import QuorumCertificate, ConsensusError
from .validators import ValidatorSet
from .encoding import canonical_json
from .hashing import digest

class FinalityError(ValueError): pass

class FinalizedBlockImporter:
    def __init__(self, *, chain_id:str, validators:ValidatorSet, database):
        self.chain_id=chain_id; self.validators=validators; self.database=database

    def import_block(self, block:dict, certificate:QuorumCertificate):
        payload={k:v for k,v in block.items() if k!="hash"}
        calculated=digest("pqchain/block/v1",canonical_json(payload)).hex()
        if calculated!=block.get("hash"): raise FinalityError("block hash mismatch")
        if certificate.step!="precommit" or certificate.height!=block.get("height") or certificate.block_hash!=calculated:
            raise FinalityError("commit certificate does not certify this block")
        if not certificate.verify(self.validators,self.chain_id): raise FinalityError("invalid BFT commit certificate")
        if block.get("proposer") not in self.validators.by_id: raise FinalityError("block proposer is not an active validator")
        if not isinstance(block.get("timestamp"),int) or isinstance(block.get("timestamp"),bool) or block["timestamp"]<0: raise FinalityError("invalid block timestamp")
        from .transaction import Transaction
        for item in block.get("transactions",[]):
            raw=dict(item); txid=raw.pop("txid",None); tx=Transaction.from_dict(raw)
            if tx.chain_id!=self.chain_id or txid!=tx.transaction_id() or not tx.verify_signature():
                raise FinalityError("transaction is invalid or belongs to another chain")
            if tx.expires_at < block["timestamp"]: raise FinalityError("transaction expired before block timestamp")
        self.database.add_block(block)
        return {"height":block["height"],"hash":calculated,"finalized":True,
                "validator_set_hash":self.validators.set_hash}
