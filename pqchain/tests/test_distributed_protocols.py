import pytest
from pqchain.crypto import generate_keypair
from pqchain.validators import Validator, ValidatorSet
from pqchain.consensus import Vote, QuorumCertificate, RoundState, ConsensusEngine, ConsensusError
from pqchain.p2p import PeerMessage, ReplayGuard, PeerProtocolError
from pqchain.state_sync import BlockRangeVerifier, SyncError
from pqchain.sharding import CrossShardIntent, CrossShardJournal, ShardError, TransferStatus
from pqchain.readiness import readiness, REQUIRED_GATES
from pqchain.upgrade import ValidatorSetChange

@pytest.fixture(scope="module")
def keys():
    return {f"v{i}": generate_keypair("ML-DSA-44") for i in range(4)}

@pytest.fixture(scope="module")
def validators(keys):
    return ValidatorSet(0,tuple(Validator(k,v.algorithm,v.public_key_pem,1) for k,v in keys.items()))

def test_weighted_quorum_is_strictly_over_two_thirds():
    vs=ValidatorSet(0,tuple(Validator(str(i),"ML-DSA-44",b"x",p) for i,p in enumerate([4,2,1,1])))
    assert vs.quorum_power==6
    assert vs.has_quorum(["0","1"])
    assert not vs.has_quorum(["0"])

def test_vote_certificate_and_round_lock(keys,validators):
    block="a"*64
    state=RoundState("test-chain",1,validators)
    assert state.set_proposal(block)
    votes=[Vote.create(chain_id="test-chain",height=1,round=0,step="prevote",block_hash=block,
                       validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem) for k,v in list(keys.items())[:3]]
    cert=None
    for vote in votes: cert=state.add_vote(vote) or cert
    assert cert and cert.verify(validators,"test-chain")
    pre=[Vote.create(chain_id="test-chain",height=1,round=0,step="precommit",block_hash=block,
                     validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem) for k,v in list(keys.items())[:3]]
    qc=None
    for vote in pre: qc=state.add_vote(vote) or qc
    assert qc and qc.step=="precommit"
    assert ConsensusEngine("test-chain",validators).finalize(qc)["block_hash"]==block

def test_duplicate_and_wrong_chain_votes_rejected(keys,validators):
    k,v=next(iter(keys.items()))
    vote=Vote.create(chain_id="test-chain",height=1,round=0,step="prevote",block_hash="b"*64,
                     validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem)
    assert vote.verify(validators,"test-chain")
    assert not vote.verify(validators,"other-chain")

def test_p2p_authentication_and_replay(keys):
    k,v=next(iter(keys.items()))
    m=PeerMessage.create(chain_id="c",sender_id=k,sequence=1,kind="gossip",payload={"x":1},
                         algorithm=v.algorithm,private_key_pem=v.private_key_pem,now=100)
    assert m.verify(chain_id="c",peer_keys={k:(v.algorithm,v.public_key_pem)},now=100)
    decoded=PeerMessage.decode(m.encode())
    guard=ReplayGuard(); guard.accept(decoded)
    with pytest.raises(PeerProtocolError): guard.accept(decoded)

def test_sync_requires_contiguous_parent():
    sync=BlockRangeVerifier("c",0,"0"*64)
    with pytest.raises(SyncError): sync.accept({"height":2,"parent_hash":"x"})

def test_cross_shard_escrow_is_idempotent_and_proof_gated():
    intent=CrossShardIntent.create(source_shard=0,destination_shard=1,sender="a",recipient="b",amount=10,nonce=0,timeout_height=20)
    journal=CrossShardJournal(); rec=journal.prepare(intent,source_balance=20,current_nonce=0,current_height=1)
    assert journal.prepare(intent,source_balance=20,current_nonce=0,current_height=1)==rec
    with pytest.raises(ShardError): journal.commit(intent.transfer_id,{},lambda *_:False)
    committed=journal.commit(intent.transfer_id,{"qc":"proof"},lambda *_:True)
    assert committed["status"]==TransferStatus.COMMITTED and committed["escrowed"]==0

def test_cross_shard_refund_waits_for_timeout():
    intent=CrossShardIntent.create(source_shard=0,destination_shard=1,sender="a",recipient="b",amount=1,nonce=0,timeout_height=5)
    j=CrossShardJournal(); j.prepare(intent,source_balance=1,current_nonce=0,current_height=1)
    with pytest.raises(ShardError): j.abort(intent.transfer_id,current_height=4,source_abort_proof={},verify_abort_proof=lambda *_:True)
    out=j.abort(intent.transfer_id,current_height=5,source_abort_proof={"qc":1},verify_abort_proof=lambda *_:True)
    assert out["status"]==TransferStatus.ABORTED

def test_readiness_fails_closed():
    report=readiness({name:True for name in REQUIRED_GATES[:-1]})
    assert not report["mainnet_ready"] and REQUIRED_GATES[-1] in report["missing"]

def test_double_sign_guard_persists_and_refuses_conflict(tmp_path,keys):
    from pqchain.consensus import DoubleSignGuard
    k,v=next(iter(keys.items()))
    one=Vote.create(chain_id="test-chain",height=9,round=0,step="prevote",block_hash="1"*64,
                    validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem)
    two=Vote.create(chain_id="test-chain",height=9,round=0,step="prevote",block_hash="2"*64,
                    validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem)
    path=tmp_path/"votes.db"; guard=DoubleSignGuard(path,chain_id="test-chain")
    assert guard.record_before_broadcast(one)
    assert not guard.record_before_broadcast(one)
    with pytest.raises(ConsensusError): guard.record_before_broadcast(two)
    guard.close(); guard=DoubleSignGuard(path,chain_id="test-chain")
    with pytest.raises(ConsensusError): guard.record_before_broadcast(two)
    guard.close()

def test_cross_shard_journal_survives_restart(tmp_path):
    path=tmp_path/"xshard.db"
    intent=CrossShardIntent.create(source_shard=1,destination_shard=2,sender="x",recipient="y",amount=7,nonce=3,timeout_height=50)
    j=CrossShardJournal(path); j.prepare(intent,source_balance=10,current_nonce=3,current_height=1); j.close()
    j=CrossShardJournal(path); rec=j.get(intent.transfer_id)
    assert rec["intent"]==intent and rec["escrowed"]==7
    j.close()

def test_locked_validator_requires_real_higher_round_validity_certificate(keys,validators):
    block_a="a"*64; block_b="b"*64
    state=RoundState("test-chain",3,validators)
    state.locked_hash=block_a; state.locked_round=0
    assert not state.set_proposal(block_b)
    state.enter_round(1)
    assert not state.set_proposal(block_b,valid_round_certificate=None)
    # A fabricated or unrelated QC is rejected; no integer-only valid-round bypass exists.
    fake=QuorumCertificate("test-chain",3,0,"prevote",block_b,validators.set_hash,tuple())
    with pytest.raises(ConsensusError): state.set_proposal(block_b,valid_round_certificate=fake)

def test_snapshot_certificate_commits_state_root(keys,validators):
    from pqchain.state_sync import StateSnapshot
    from pqchain.consensus import Vote,QuorumCertificate
    balances={"alice":10,"bob":5}; nonces={"alice":1,"bob":0}
    placeholder=QuorumCertificate("test-chain",4,0,"precommit","0"*64,validators.set_hash,tuple())
    snap=StateSnapshot("test-chain",4,"f"*64,balances,nonces,validators.set_hash,placeholder)
    votes=[]
    for k,v in list(keys.items())[:3]:
        votes.append(Vote.create(chain_id="test-chain",height=4,round=0,step="precommit",block_hash=snap.checkpoint_hash,
                                 validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem))
    qc=QuorumCertificate.assemble(votes,validators,"test-chain")
    snap=StateSnapshot("test-chain",4,"f"*64,balances,nonces,validators.set_hash,qc)
    assert snap.verify(validators,"test-chain")
    altered=StateSnapshot("test-chain",4,"f"*64,{"alice":11,"bob":4},nonces,validators.set_hash,qc)
    assert not altered.verify(validators,"test-chain")

def test_validator_node_enforces_weighted_leader_and_votes(keys,validators,tmp_path):
    from pqchain.node import ValidatorNode
    # height 1, total power 4, sorted v0 is selected for round 0
    k,v="v0",keys["v0"]
    node=ValidatorNode(chain_id="test-chain",validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem,
                       validators=validators,height=1,vote_journal_path=tmp_path/"v0votes.db",state_db_path=tmp_path/"v0state.db")
    assert node.proposer_for()=="v0"
    with pytest.raises(ConsensusError): node.receive_proposal(proposer_id="v1",block_hash="a"*64)
    assert node.receive_proposal(proposer_id="v0",block_hash="a"*64)
    vote=node.make_prevote()
    assert vote.validator_id=="v0" and vote.step=="prevote"
    node.close()

def test_finalized_importer_requires_quorum_and_validates_block(keys,validators,tmp_path):
    from pqchain.storage import ChainDB
    from pqchain.chain import Chain
    from pqchain.finality import FinalizedBlockImporter,FinalityError
    from pqchain.merkle import merkle_root
    from pqchain.encoding import canonical_json
    from pqchain.hashing import digest
    db=ChainDB(tmp_path/"final.db"); Chain(db,"test-chain",{})
    payload={"height":1,"parent_hash":db.tip(),"timestamp":1,"proposer":"v0",
             "tx_root":merkle_root([]).hex(),"transactions":[],"state_updates":[]}
    block={**payload,"hash":digest("pqchain/block/v1",canonical_json(payload)).hex()}
    votes=[Vote.create(chain_id="test-chain",height=1,round=0,step="precommit",block_hash=block["hash"],
                       validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem) for k,v in list(keys.items())[:3]]
    qc=QuorumCertificate.assemble(votes,validators,"test-chain")
    importer=FinalizedBlockImporter(chain_id="test-chain",validators=validators,database=db)
    result=importer.import_block(block,qc)
    assert result["finalized"] and db.height()==1
    db.close()

def test_chain_database_cannot_be_reused_for_another_chain(tmp_path):
    from pqchain.storage import ChainDB
    from pqchain.chain import Chain
    db=ChainDB(tmp_path/"chain-binding.db"); Chain(db,"chain-A",{})
    with pytest.raises(ValueError,match="different chain id"):
        Chain(db,"chain-B",{})
    db.close()

def test_peer_decoder_rejects_duplicate_json_keys():
    from pqchain.p2p import PeerMessage,PeerProtocolError
    raw=b'{"chain_id":"a","chain_id":"b","sender_id":"x","sequence":1,"timestamp":1,"kind":"x","payload":{},"algorithm":"ML-DSA-44","signature":"AA=="}'
    with pytest.raises(PeerProtocolError): PeerMessage.decode(raw)

def test_higher_round_validity_certificate_allows_safe_unlock(keys,validators):
    block_a="a"*64; block_b="b"*64
    votes=[Vote.create(chain_id="test-chain",height=7,round=1,step="prevote",block_hash=block_b,
                       validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem) for k,v in list(keys.items())[:3]]
    qc=QuorumCertificate.assemble(votes,validators,"test-chain")
    state=RoundState("test-chain",7,validators,round=2,locked_hash=block_a,locked_round=0)
    assert state.set_proposal(block_b,valid_round_certificate=qc)
    local=state.vote_for_proposal(validator_id="v0",algorithm=keys["v0"].algorithm,private_key_pem=keys["v0"].private_key_pem)
    assert local.block_hash==block_b

def test_consensus_lock_survives_node_restart(keys,validators,tmp_path):
    from pqchain.node import ValidatorNode
    state_path=tmp_path/"consensus.db"; votes_path=tmp_path/"votes.db"
    k,v="v0",keys["v0"]
    node=ValidatorNode(chain_id="test-chain",validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem,
                       validators=validators,height=11,vote_journal_path=votes_path,state_db_path=state_path)
    node.state.locked_hash="c"*64; node.state.locked_round=2; node.state.valid_hash="c"*64; node.state.valid_round=2
    node.state.round=3; node.state_store.save(node.state); node.close()
    node=ValidatorNode(chain_id="test-chain",validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem,
                       validators=validators,height=11,vote_journal_path=votes_path,state_db_path=state_path)
    assert node.state.locked_hash=="c"*64 and node.state.locked_round==2 and node.state.round==3
    with pytest.raises(ValueError,match="height differs"):
        ValidatorNode(chain_id="test-chain",validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem,
                      validators=validators,height=12,vote_journal_path=tmp_path/"votes2.db",state_db_path=state_path)
    node.close()

def test_p2p_replay_sequence_persists_after_restart(tmp_path,keys):
    from pqchain.p2p import ReplayGuard
    k,v="v0",keys["v0"]
    msg=PeerMessage.create(chain_id="c",sender_id=k,sequence=8,kind="gossip",payload={},algorithm=v.algorithm,
                           private_key_pem=v.private_key_pem,now=50)
    path=tmp_path/"replay.db"; guard=ReplayGuard(path); guard.accept(msg); guard.close()
    guard=ReplayGuard(path)
    with pytest.raises(PeerProtocolError): guard.accept(msg)
    guard.close()

def test_equivocation_is_detected(keys,validators):
    k,v="v0",keys["v0"]
    state=RoundState("test-chain",2,validators)
    a=Vote.create(chain_id="test-chain",height=2,round=0,step="prevote",block_hash="a"*64,
                  validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem)
    b=Vote.create(chain_id="test-chain",height=2,round=0,step="prevote",block_hash="b"*64,
                  validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem)
    state.add_vote(a); state.add_vote(b)
    assert len(state.equivocations)==1

def test_four_validator_round_reaches_quorum_finality(keys,validators,tmp_path):
    from pqchain.node import ValidatorNode
    from pqchain.storage import ChainDB
    from pqchain.chain import Chain
    from pqchain.finality import FinalizedBlockImporter
    from pqchain.merkle import merkle_root
    from pqchain.encoding import canonical_json
    from pqchain.hashing import digest
    db=ChainDB(tmp_path/"replica.db"); Chain(db,"test-chain",{})
    nodes=[]
    for k,v in keys.items():
        nodes.append(ValidatorNode(chain_id="test-chain",validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem,
                    validators=validators,height=1,vote_journal_path=tmp_path/f"{k}-votes.db",state_db_path=tmp_path/f"{k}-state.db"))
    payload={"height":1,"parent_hash":db.tip(),"timestamp":1,"proposer":"v0",
             "tx_root":merkle_root([]).hex(),"transactions":[],"state_updates":[]}
    block_hash=digest("pqchain/block/v1",canonical_json(payload)).hex()
    for node in nodes: assert node.receive_proposal(proposer_id="v0",block_hash=block_hash)
    prevotes=[node.make_prevote() for node in nodes]
    precommits=[]
    for node in nodes:
        local_precommit=None
        for vote in prevotes:
            result=node.receive_vote(vote)
            if result["local_precommit"] is not None: local_precommit=result["local_precommit"]
        assert local_precommit is not None
        precommits.append(local_precommit)
    final_cert=None
    for node in nodes:
        for vote in precommits:
            result=node.receive_vote(vote)
            if result["certificate"]:
                final_cert=result["certificate"]
                break
    assert final_cert and final_cert.verify(validators,"test-chain")
    block={**payload,"hash":block_hash}
    assert FinalizedBlockImporter(chain_id="test-chain",validators=validators,database=db).import_block(block,final_cert)["finalized"]
    assert db.height()==1
    db.close()
    for node in nodes: node.close()

def test_peer_rpc_routes_authenticated_votes_to_consensus(keys,validators,tmp_path):
    from pqchain.node import ValidatorNode
    from pqchain.p2p import PeerMessage
    v0=keys["v0"]; v1=keys["v1"]
    node0=ValidatorNode(chain_id="test-chain",validator_id="v0",algorithm=v0.algorithm,private_key_pem=v0.private_key_pem,
        validators=validators,height=1,vote_journal_path=tmp_path/"v0-v.db",state_db_path=tmp_path/"v0-s.db")
    node1=ValidatorNode(chain_id="test-chain",validator_id="v1",algorithm=v1.algorithm,private_key_pem=v1.private_key_pem,
        validators=validators,height=1,vote_journal_path=tmp_path/"v1-v.db",state_db_path=tmp_path/"v1-s.db")
    block="d"*64
    proposal=PeerMessage.create(chain_id="test-chain",sender_id="v0",sequence=1,kind="proposal",
        payload={"block_hash":block},algorithm=v0.algorithm,private_key_pem=v0.private_key_pem,now=100)
    assert proposal.verify(chain_id="test-chain",peer_keys={"v0":(v0.algorithm,v0.public_key_pem)},now=100)
    assert node1.peer_handlers()["proposal"](proposal)["accepted"]
    vote=node0.make_prevote()
    message=PeerMessage.create(chain_id="test-chain",sender_id="v0",sequence=2,kind="vote",
        payload={"vote":vote.to_dict()},algorithm=v0.algorithm,private_key_pem=v0.private_key_pem,now=100)
    result=node1.peer_handlers()["vote"](message)
    assert result["local_precommit"] is None
    forged=PeerMessage.create(chain_id="test-chain",sender_id="v1",sequence=3,kind="vote",
        payload={"vote":vote.to_dict()},algorithm=v1.algorithm,private_key_pem=v1.private_key_pem,now=100)
    with pytest.raises(ConsensusError): node1.peer_handlers()["vote"](forged)
    node0.close(); node1.close()
