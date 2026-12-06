"""Immutable, weighted validator sets and quorum arithmetic.

Validator-set changes are epoch-bound and require a commit certificate from
its predecessor set. This module is a protocol reference, not governance policy.
"""
from __future__ import annotations
from dataclasses import dataclass
import base64
from .encoding import canonical_json
from .hashing import digest
from .crypto import verify

@dataclass(frozen=True)
class Validator:
    validator_id: str
    algorithm: str
    public_key_pem: bytes
    power: int = 1

    def __post_init__(self):
        if not self.validator_id or len(self.validator_id) > 128:
            raise ValueError("invalid validator id")
        if not isinstance(self.power,int) or isinstance(self.power,bool) or self.power <= 0 or self.power >= 2**63:
            raise ValueError("validator power must be positive and bounded")
        if not self.public_key_pem or len(self.public_key_pem) > 65536:
            raise ValueError("invalid validator public key")

    def to_dict(self):
        return {"validator_id": self.validator_id, "algorithm": self.algorithm,
                "public_key": base64.b64encode(self.public_key_pem).decode(), "power": self.power}

@dataclass(frozen=True)
class ValidatorSet:
    epoch: int
    validators: tuple[Validator, ...]

    def __post_init__(self):
        if not isinstance(self.epoch,int) or isinstance(self.epoch,bool) or self.epoch < 0 or not self.validators:
            raise ValueError("validator set requires non-negative epoch and members")
        ids = [v.validator_id for v in self.validators]
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate validator id")
        if sum(v.power for v in self.validators) >= 2**63:
            raise ValueError("total validator power overflow")

    @property
    def total_power(self): return sum(v.power for v in self.validators)

    @property
    def quorum_power(self):
        # Strictly more than 2/3; integer-safe.
        return (2 * self.total_power) // 3 + 1

    @property
    def by_id(self): return {v.validator_id: v for v in self.validators}

    @property
    def set_hash(self):
        body={"epoch":self.epoch,"validators":[v.to_dict() for v in sorted(self.validators,key=lambda x:x.validator_id)]}
        return digest("pqchain/validator-set/v1",canonical_json(body)).hex()

    def has_quorum(self, signer_ids):
        supplied=list(signer_ids)
        ids=set(supplied)
        if len(ids) != len(supplied): return False
        return sum(self.by_id[i].power for i in ids if i in self.by_id) >= self.quorum_power and ids.issubset(self.by_id)

    def verify_signatures(self, payload: bytes, signatures: dict[str, tuple[str, bytes]]) -> bool:
        if len(signatures) != len(set(signatures)): return False
        power=0
        for validator_id,(algorithm,signature) in signatures.items():
            v=self.by_id.get(validator_id)
            if v is None or algorithm != v.algorithm: return False
            if not verify(algorithm,v.public_key_pem,payload,signature): return False
            power += v.power
        return power >= self.quorum_power

    def to_dict(self):
        return {"epoch":self.epoch,"validators":[v.to_dict() for v in self.validators],"set_hash":self.set_hash}

    @classmethod
    def from_dict(cls, raw):
        members=tuple(Validator(x["validator_id"],x["algorithm"],base64.b64decode(x["public_key"],validate=True),x["power"]) for x in raw["validators"])
        result=cls(raw["epoch"],members)
        if raw.get("set_hash") != result.set_hash: raise ValueError("validator set hash mismatch")
        return result
