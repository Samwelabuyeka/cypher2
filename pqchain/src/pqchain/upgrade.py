"""Validator-set transition certificates with epoch and replay protection."""
from __future__ import annotations
from dataclasses import dataclass
from .validators import ValidatorSet
from .consensus import QuorumCertificate
from .encoding import canonical_json
from .hashing import digest

class UpgradeError(ValueError): pass

@dataclass(frozen=True)
class ValidatorSetChange:
    chain_id:str; activation_height:int; old_set_hash:str; new_set:ValidatorSet
    @property
    def change_hash(self):
        return digest("pqchain/upgrade/validator-set/v1",canonical_json({"chain_id":self.chain_id,
            "activation_height":self.activation_height,"old_set_hash":self.old_set_hash,
            "new_set":self.new_set.to_dict()})).hex()
    def verify(self, old_set:ValidatorSet, certificate:QuorumCertificate):
        return (self.activation_height>0 and self.new_set.epoch==old_set.epoch+1 and
                self.old_set_hash==old_set.set_hash and certificate.height==self.activation_height-1 and
                certificate.block_hash==self.change_hash and certificate.step=="precommit" and
                certificate.verify(old_set,self.chain_id))
