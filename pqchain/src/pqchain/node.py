"""Single-validator node orchestration around the PQ BFT protocol primitives.

This node object is suitable for deterministic multi-node simulations and
controlled testnets. Production deployment still requires protocol review,
network orchestration, durable consensus-state recovery and external audits.
"""
from __future__ import annotations
from .consensus import RoundState, Vote, QuorumCertificate, DoubleSignGuard, ConsensusStateStore, ConsensusError
from .validators import ValidatorSet

class ValidatorNode:
    def __init__(self, *, chain_id:str, validator_id:str, algorithm:str, private_key_pem:bytes,
                 validators:ValidatorSet, height:int, vote_journal_path="pqchain-votes.sqlite3", state_db_path="pqchain-consensus.sqlite3"):
        member=validators.by_id.get(validator_id)
        if member is None or member.algorithm!=algorithm:
            raise ValueError("local validator is not in the active validator set")
        self.chain_id=chain_id; self.validator_id=validator_id; self.algorithm=algorithm
        self.private_key_pem=private_key_pem; self.validators=validators
        self.state=RoundState(chain_id,height,validators)
        self.state_store=ConsensusStateStore(state_db_path,chain_id=chain_id,validator_set_hash=validators.set_hash)
        saved=self.state_store.load()
        if saved:
            if saved["height"]!=height: raise ValueError("persisted consensus height differs; explicit verified height transition required")
            self.state.round=saved["round"]; self.state.locked_hash=saved["locked_hash"]
            self.state.locked_round=saved["locked_round"]; self.state.valid_hash=saved["valid_hash"]
            self.state.valid_round=saved["valid_round"]; self.state.committed_hash=saved["committed_hash"]
        self.vote_guard=DoubleSignGuard(vote_journal_path,chain_id=chain_id)

    def proposer_for(self, round_number:int|None=None):
        r=self.state.round if round_number is None else round_number
        if r<0: raise ValueError("round cannot be negative")
        slot=(self.state.height-1+r)%self.validators.total_power
        for v in sorted(self.validators.validators,key=lambda x:x.validator_id):
            if slot<v.power: return v.validator_id
            slot-=v.power
        raise AssertionError("weighted proposer selection invariant failed")

    def receive_proposal(self, *, proposer_id:str, block_hash:str, valid_round_certificate:QuorumCertificate|None=None):
        if proposer_id!=self.proposer_for(): raise ConsensusError("proposal from non-proposer")
        return self.state.set_proposal(block_hash,valid_round_certificate=valid_round_certificate)

    def make_prevote(self):
        vote=self.state.vote_for_proposal(validator_id=self.validator_id,algorithm=self.algorithm,
                                          private_key_pem=self.private_key_pem)
        self.vote_guard.record_before_broadcast(vote)
        self.state_store.save(self.state)
        return vote

    def receive_vote(self, vote:Vote):
        certificate=self.state.add_vote(vote)
        self.state_store.save(self.state)
        if certificate and certificate.step=="prevote" and certificate.block_hash:
            local=self.state.precommit_for_valid(validator_id=self.validator_id,algorithm=self.algorithm,
                                                 private_key_pem=self.private_key_pem)
            self.vote_guard.record_before_broadcast(local)
            self.state_store.save(self.state)
            return {"certificate":certificate,"local_precommit":local}
        return {"certificate":certificate,"local_precommit":None}

    def enter_round(self, round_number:int):
        self.state.enter_round(round_number); self.state_store.save(self.state)
    def close(self):
        self.vote_guard.close(); self.state_store.close()

    def peer_handlers(self):
        """Handlers for PeerServer; sender identity is already mTLS/PQ authenticated there."""
        return {"proposal":self._handle_proposal,"vote":self._handle_vote,"status":self._handle_status}

    def _handle_proposal(self, message):
        from .consensus import QuorumCertificate
        payload=message.payload
        if set(payload)-{"block_hash","valid_round_certificate"}: raise ConsensusError("unexpected proposal fields")
        qc=QuorumCertificate.from_dict(payload["valid_round_certificate"]) if payload.get("valid_round_certificate") else None
        accepted=self.receive_proposal(proposer_id=message.sender_id,block_hash=payload["block_hash"],valid_round_certificate=qc)
        return {"accepted":bool(accepted),"height":self.state.height,"round":self.state.round}

    def _handle_vote(self, message):
        if set(message.payload)!={"vote"}: raise ConsensusError("invalid vote message fields")
        vote=Vote.from_dict(message.payload["vote"])
        if vote.validator_id!=message.sender_id: raise ConsensusError("peer identity does not match vote signer")
        result=self.receive_vote(vote)
        return {"certificate":result["certificate"].to_dict() if result["certificate"] else None,
                "local_precommit":result["local_precommit"].to_dict() if result["local_precommit"] else None}

    def _handle_status(self, message):
        return {"validator_id":self.validator_id,"height":self.state.height,"round":self.state.round,
                "locked_hash":self.state.locked_hash,"locked_round":self.state.locked_round,
                "valid_hash":self.state.valid_hash,"valid_round":self.state.valid_round,
                "committed_hash":self.state.committed_hash,"validator_set_hash":self.validators.set_hash}
