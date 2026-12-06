"""PQ-signed, round-based BFT consensus reference state machine.

Implements weighted >2/3 prevote/precommit certificates and Tendermint-style
locking rules. It is intentionally not advertised as production consensus:
network scheduling, proposer accountability, timeout proofs, formal safety
proofs and an independently reviewed implementation are still required.
"""
from __future__ import annotations
from dataclasses import dataclass, field
import base64
from .encoding import canonical_json
from .hashing import digest
from .crypto import sign, verify
from .validators import ValidatorSet

class ConsensusError(ValueError): pass
class ConsensusNotConfigured(ConsensusError): pass

@dataclass(frozen=True)
class Vote:
    chain_id: str
    height: int
    round: int
    step: str
    block_hash: str | None
    validator_id: str
    algorithm: str
    signature: bytes

    def unsigned(self):
        return {"chain_id":self.chain_id,"height":self.height,"round":self.round,"step":self.step,
                "block_hash":self.block_hash,"validator_id":self.validator_id,"algorithm":self.algorithm}

    @classmethod
    def create(cls, *, chain_id, height, round, step, block_hash, validator_id, algorithm, private_key_pem):
        if not isinstance(chain_id,str) or not chain_id or not isinstance(validator_id,str) or not validator_id: raise ConsensusError("invalid chain or validator id")
        if not isinstance(height,int) or isinstance(height,bool) or not isinstance(round,int) or isinstance(round,bool): raise ConsensusError("height and round must be integers")
        if not isinstance(algorithm,str) or not algorithm: raise ConsensusError("invalid signature algorithm")
        if step not in {"prevote","precommit"}: raise ConsensusError("invalid vote step")
        if height < 1 or round < 0: raise ConsensusError("invalid height or round")
        if block_hash is not None and (len(block_hash)!=64 or any(c not in "0123456789abcdef" for c in block_hash)):
            raise ConsensusError("invalid block hash")
        fields={"chain_id":chain_id,"height":height,"round":round,"step":step,"block_hash":block_hash,
                "validator_id":validator_id,"algorithm":algorithm}
        payload=digest("pqchain/consensus/vote/v1",canonical_json(fields))
        return cls(**fields,signature=sign(algorithm,private_key_pem,payload))

    def verify(self, validators: ValidatorSet, chain_id: str) -> bool:
        v=validators.by_id.get(self.validator_id)
        if not v or self.chain_id!=chain_id or v.algorithm!=self.algorithm: return False
        if not isinstance(self.height,int) or isinstance(self.height,bool) or not isinstance(self.round,int) or isinstance(self.round,bool) or self.height<1 or self.round<0 or self.step not in {"prevote","precommit"}: return False
        if self.block_hash is not None and (len(self.block_hash)!=64 or any(c not in "0123456789abcdef" for c in self.block_hash)): return False
        payload=digest("pqchain/consensus/vote/v1",canonical_json(self.unsigned()))
        return verify(self.algorithm,v.public_key_pem,payload,self.signature)

    def to_dict(self): return {**self.unsigned(),"signature":base64.b64encode(self.signature).decode()}

    @classmethod
    def from_dict(cls, raw):
        expected={"chain_id","height","round","step","block_hash","validator_id","algorithm","signature"}
        if not isinstance(raw,dict) or set(raw)!=expected: raise ValueError("invalid vote fields")
        fields={k:raw[k] for k in ("chain_id","height","round","step","block_hash","validator_id","algorithm")}
        return cls(**fields,signature=base64.b64decode(raw["signature"],validate=True))

@dataclass(frozen=True)
class QuorumCertificate:
    chain_id: str
    height: int
    round: int
    step: str
    block_hash: str
    validator_set_hash: str
    votes: tuple[Vote,...]

    def verify(self, validators: ValidatorSet, chain_id: str) -> bool:
        if self.chain_id!=chain_id or self.validator_set_hash!=validators.set_hash or self.step not in {"prevote","precommit"}: return False
        if not isinstance(self.height,int) or isinstance(self.height,bool) or not isinstance(self.round,int) or isinstance(self.round,bool) or self.height<1 or self.round<0 or len(self.block_hash)!=64 or any(c not in "0123456789abcdef" for c in self.block_hash): return False
        seen=set(); power=0
        for vote in self.votes:
            if vote.validator_id in seen: return False
            seen.add(vote.validator_id)
            if (vote.height,vote.round,vote.step,vote.block_hash)!=(self.height,self.round,self.step,self.block_hash): return False
            if not vote.verify(validators,chain_id): return False
            power += validators.by_id[vote.validator_id].power
        return power>=validators.quorum_power

    @classmethod
    def assemble(cls, votes, validators, chain_id):
        votes=tuple(votes)
        if not votes: raise ConsensusError("empty certificate")
        first=votes[0]
        cert=cls(chain_id,first.height,first.round,first.step,first.block_hash or "",validators.set_hash,votes)
        if first.block_hash is None or not cert.verify(validators,chain_id): raise ConsensusError("votes do not form a valid quorum certificate")
        return cert

    def to_dict(self):
        return {"chain_id":self.chain_id,"height":self.height,"round":self.round,"step":self.step,
                "block_hash":self.block_hash,"validator_set_hash":self.validator_set_hash,
                "votes":[v.to_dict() for v in self.votes]}

    @classmethod
    def from_dict(cls, raw):
        expected={"chain_id","height","round","step","block_hash","validator_set_hash","votes"}
        if not isinstance(raw,dict) or set(raw)!=expected or not isinstance(raw["votes"],list): raise ValueError("invalid quorum certificate fields")
        return cls(raw["chain_id"],raw["height"],raw["round"],raw["step"],raw["block_hash"],
                   raw["validator_set_hash"],tuple(Vote.from_dict(v) for v in raw["votes"]))

@dataclass
class RoundState:
    chain_id: str
    height: int
    validators: ValidatorSet
    round: int = 0
    locked_hash: str | None = None
    locked_round: int = -1
    valid_hash: str | None = None
    valid_round: int = -1
    proposal_hash: str | None = None
    proposal_valid_round: int = -1
    certificates_emitted: set[tuple[int,str,str]] = field(default_factory=set)
    prevotes: dict[tuple[int,str|None],dict[str,Vote]] = field(default_factory=dict)
    precommits: dict[tuple[int,str|None],dict[str,Vote]] = field(default_factory=dict)
    committed_hash: str | None = None
    equivocations: list[tuple[Vote,Vote]] = field(default_factory=list)

    def set_proposal(self, block_hash: str, *, valid_round_certificate: QuorumCertificate | None = None):
        if self.committed_hash: raise ConsensusError("height already committed")
        if len(block_hash)!=64 or any(c not in "0123456789abcdef" for c in block_hash): raise ConsensusError("invalid proposal hash")
        valid_round=-1
        if valid_round_certificate is not None:
            qc=valid_round_certificate
            if qc.step!="prevote" or qc.block_hash!=block_hash or qc.height!=self.height or qc.round>=self.round or not qc.verify(self.validators,self.chain_id):
                raise ConsensusError("invalid valid-round prevote certificate")
            valid_round=qc.round
        if self.locked_hash and block_hash!=self.locked_hash and valid_round<=self.locked_round:
            self.proposal_hash=None
            return False
        self.proposal_hash=block_hash
        self.proposal_valid_round=valid_round
        return True

    def vote_for_proposal(self, *, validator_id, algorithm, private_key_pem):
        # A locked validator only prevotes a different value when a higher-round
        # valid-value proof is supplied and accepted by the caller.
        choice=self.proposal_hash
        if self.locked_hash and choice!=self.locked_hash and self.proposal_valid_round<=self.locked_round:
            choice=None
        return Vote.create(chain_id=self.chain_id,height=self.height,round=self.round,step="prevote",
                           block_hash=choice,validator_id=validator_id,algorithm=algorithm,private_key_pem=private_key_pem)

    def add_vote(self, vote: Vote):
        if self.committed_hash: raise ConsensusError("height already committed")
        if vote.height!=self.height or vote.round!=self.round: raise ConsensusError("vote for unexpected height or round")
        if not vote.verify(self.validators,self.chain_id): raise ConsensusError("invalid vote signature or validator")
        bucket_map=self.prevotes if vote.step=="prevote" else self.precommits
        key=(vote.round,vote.block_hash); bucket=bucket_map.setdefault(key,{})
        # A validator may only cast one vote per step and round. Preserve proof of equivocation.
        for (r,_), existing in bucket_map.items():
            if r==vote.round and vote.validator_id in existing:
                prior=existing[vote.validator_id]
                if prior.to_dict()!=vote.to_dict(): self.equivocations.append((prior,vote))
                return None
        bucket[vote.validator_id]=vote
        power=sum(self.validators.by_id[i].power for i in bucket)
        cert_key=(self.round,vote.step,vote.block_hash or "<nil>")
        if power < self.validators.quorum_power or cert_key in self.certificates_emitted: return None
        if vote.step=="prevote":
            if vote.block_hash is None: return None
            self.valid_hash=vote.block_hash; self.valid_round=self.round
            if self.locked_hash is None or self.locked_hash==vote.block_hash or self.round>self.locked_round:
                self.locked_hash=vote.block_hash; self.locked_round=self.round
            self.certificates_emitted.add(cert_key)
            return QuorumCertificate.assemble(tuple(bucket.values()),self.validators,self.chain_id)
        if vote.step=="precommit" and vote.block_hash is not None:
            cert=QuorumCertificate.assemble(tuple(bucket.values()),self.validators,self.chain_id)
            self.committed_hash=vote.block_hash; self.certificates_emitted.add(cert_key)
            return cert
        return None

    def enter_round(self, new_round: int):
        if new_round<=self.round: raise ConsensusError("round must increase")
        if self.committed_hash: raise ConsensusError("height already committed")
        self.round=new_round; self.proposal_hash=None; self.proposal_valid_round=-1

    def precommit_for_valid(self, *, validator_id, algorithm, private_key_pem):
        choice=self.valid_hash
        return Vote.create(chain_id=self.chain_id,height=self.height,round=self.round,step="precommit",
                           block_hash=choice,validator_id=validator_id,algorithm=algorithm,private_key_pem=private_key_pem)

class ConsensusEngine:
    """Guard rail: no block is finalized without a verified BFT commit certificate."""
    def __init__(self, chain_id: str | None = None, validators: ValidatorSet | None = None):
        self.chain_id=chain_id; self.validators=validators; self.finalized:dict[int,str]={}

    def propose(self, block: object):
        if self.validators is None or self.chain_id is None:
            raise ConsensusNotConfigured("validator set and chain id are required; single-node production is disabled")
        raise ConsensusError("use the round-based protocol state machine to collect quorum certificates")

    def finalize(self, certificate: QuorumCertificate, expected_parent: str | None = None):
        if self.validators is None or self.chain_id is None:
            raise ConsensusNotConfigured("validator set and chain id are required")
        if certificate.step!="precommit" or not certificate.verify(self.validators,self.chain_id):
            raise ConsensusError("missing or invalid precommit quorum certificate")
        old=self.finalized.get(certificate.height)
        if old and old!=certificate.block_hash: raise ConsensusError("conflicting finality at same height")
        self.finalized[certificate.height]=certificate.block_hash
        return {"height":certificate.height,"block_hash":certificate.block_hash,"certificate":certificate.to_dict()}

class DoubleSignGuard:
    """Durable anti-double-sign journal. Must be called before broadcasting every vote."""
    def __init__(self, path="pqchain-votes.sqlite3", *, chain_id:str):
        import sqlite3
        self.chain_id=chain_id
        self.conn=sqlite3.connect(str(path),check_same_thread=False,isolation_level=None)
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("CREATE TABLE IF NOT EXISTS signed_votes_v2(chain_id TEXT,height INTEGER,round INTEGER,step TEXT,validator_id TEXT,block_hash TEXT,payload TEXT NOT NULL,PRIMARY KEY(chain_id,height,round,step,validator_id))")

    def record_before_broadcast(self, vote:Vote):
        from .encoding import canonical_json
        if vote.chain_id!=self.chain_id: raise ConsensusError("vote belongs to another chain")
        key=(self.chain_id,vote.height,vote.round,vote.step,vote.validator_id)
        raw=canonical_json(vote.unsigned()).decode()
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            old=self.conn.execute("SELECT payload FROM signed_votes_v2 WHERE chain_id=? AND height=? AND round=? AND step=? AND validator_id=?",key).fetchone()
            if old:
                if old[0]!=raw: raise ConsensusError("refusing to double-sign: conflicting vote already persisted")
                self.conn.execute("COMMIT"); return False
            self.conn.execute("INSERT INTO signed_votes_v2 VALUES(?,?,?,?,?,?,?)",(*key,vote.block_hash or "<nil>",raw))
            self.conn.execute("COMMIT"); return True
        except Exception:
            self.conn.execute("ROLLBACK"); raise

    def close(self): self.conn.close()

class ConsensusStateStore:
    """Durable validator lock/round state; persist before any vote is broadcast."""
    def __init__(self, path="pqchain-consensus.sqlite3", *, chain_id:str, validator_set_hash:str):
        import sqlite3
        self.chain_id=chain_id; self.validator_set_hash=validator_set_hash
        self.conn=sqlite3.connect(str(path),check_same_thread=False,isolation_level=None)
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("CREATE TABLE IF NOT EXISTS consensus_state_v2(singleton INTEGER PRIMARY KEY CHECK(singleton=1),chain_id TEXT NOT NULL,validator_set_hash TEXT NOT NULL,height INTEGER NOT NULL,round INTEGER NOT NULL,locked_hash TEXT,locked_round INTEGER NOT NULL,valid_hash TEXT,valid_round INTEGER NOT NULL,committed_hash TEXT)")
        identity=self.conn.execute("SELECT chain_id,validator_set_hash FROM consensus_state_v2 WHERE singleton=1").fetchone()
        if identity and identity!=(chain_id,validator_set_hash):
            self.conn.close(); raise ValueError("persisted consensus state belongs to another chain or validator set")

    def load(self):
        row=self.conn.execute("SELECT height,round,locked_hash,locked_round,valid_hash,valid_round,committed_hash FROM consensus_state_v2 WHERE singleton=1").fetchone()
        if row is None:return None
        return dict(zip(("height","round","locked_hash","locked_round","valid_hash","valid_round","committed_hash"),row))

    def save(self, state:RoundState):
        self.conn.execute("INSERT INTO consensus_state_v2 VALUES(1,?,?,?,?,?,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET height=excluded.height,round=excluded.round,locked_hash=excluded.locked_hash,locked_round=excluded.locked_round,valid_hash=excluded.valid_hash,valid_round=excluded.valid_round,committed_hash=excluded.committed_hash",
            (self.chain_id,self.validator_set_hash,state.height,state.round,state.locked_hash,state.locked_round,state.valid_hash,state.valid_round,state.committed_hash))

    def close(self): self.conn.close()
