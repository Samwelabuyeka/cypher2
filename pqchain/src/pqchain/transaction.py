"""Versioned, signed PQ transaction."""
from dataclasses import dataclass
import base64
from .encoding import canonical_json
from .hashing import digest
from .crypto import sign, verify

@dataclass(frozen=True)
class Transaction:
    chain_id:str; sender:str; recipient:str; amount:int; nonce:int; expires_at:int
    algorithm:str; public_key:str; signature:str=""; version:int=1
    def __post_init__(self):
        for n in ("chain_id","sender","recipient","algorithm","public_key"):
            if not isinstance(getattr(self,n),str) or not getattr(self,n): raise ValueError(f"{n} must not be empty")
        if not isinstance(self.amount,int) or isinstance(self.amount,bool) or not 0<self.amount<2**63: raise ValueError("amount out of range")
        if not isinstance(self.nonce,int) or isinstance(self.nonce,bool) or not 0<=self.nonce<2**63: raise ValueError("nonce out of range")
        if not isinstance(self.expires_at,int) or isinstance(self.expires_at,bool) or not 0<=self.expires_at<2**63: raise ValueError("expiry out of range")
        if self.version!=1: raise ValueError("unsupported transaction version")
    def unsigned_dict(self):
        return {"version":self.version,"chain_id":self.chain_id,"sender":self.sender,"recipient":self.recipient,"amount":self.amount,"nonce":self.nonce,"expires_at":self.expires_at,"algorithm":self.algorithm,"public_key":self.public_key}
    def signing_payload(self): return digest("pqchain/transaction/sign/v1",canonical_json(self.unsigned_dict()))
    def signed(self, private_key_pem:bytes):
        sig=sign(self.algorithm,private_key_pem,self.signing_payload())
        return Transaction(**self.unsigned_dict(),signature=base64.b64encode(sig).decode())
    def address(self):
        # The sender is cryptographically bound to the signing public key.
        return digest("pqchain/address/v1", self.public_key.encode()).hex()
    def verify_signature(self):
        try:
            if self.sender != self.address(): return False
            if len(self.public_key) > 16_384 or len(self.signature) > 100_000: return False
            sig = base64.b64decode(self.signature, validate=True)
            return verify(self.algorithm,self.public_key.encode(),self.signing_payload(),sig)
        except Exception: return False
    def to_dict(self): return {**self.unsigned_dict(),"signature":self.signature}
    @classmethod
    def from_dict(cls,d): return cls(**d)
    def transaction_id(self): return digest("pqchain/transaction/id/v1",canonical_json(self.to_dict())).hex()
