"""Reproducible local microbenchmark for PQ-signed 4-validator round messages.

This measures signing/verification and in-process certificate assembly only.
It is NOT a distributed TPS or finality benchmark.
"""
import json, platform, statistics, time
from pqchain.crypto import generate_keypair
from pqchain.validators import Validator, ValidatorSet
from pqchain.consensus import Vote, QuorumCertificate

N=4; ROUNDS=5; CHAIN="pqchain-benchmark"
keys={f"v{i}":generate_keypair("ML-DSA-65") for i in range(N)}
validators=ValidatorSet(0,tuple(Validator(k,v.algorithm,v.public_key_pem) for k,v in keys.items()))
sign_ms=[]; verify_ms=[]; certificate_ms=[]
for r in range(ROUNDS):
    block_hash=f"{r+1:064x}"
    votes=[]
    for k,v in keys.items():
        start=time.perf_counter_ns()
        vote=Vote.create(chain_id=CHAIN,height=r+1,round=0,step="precommit",block_hash=block_hash,
                         validator_id=k,algorithm=v.algorithm,private_key_pem=v.private_key_pem)
        sign_ms.append((time.perf_counter_ns()-start)/1e6)
        votes.append(vote)
    for vote in votes:
        start=time.perf_counter_ns(); vote.verify(validators,CHAIN)
        verify_ms.append((time.perf_counter_ns()-start)/1e6)
    start=time.perf_counter_ns(); QuorumCertificate.assemble(votes[:3],validators,CHAIN)
    certificate_ms.append((time.perf_counter_ns()-start)/1e6)
result={"scope":"local PQ signature + in-process QC microbenchmark; not network TPS/finality",
        "python":platform.python_version(),"platform":platform.platform(),"algorithm":"ML-DSA-65",
        "validators":N,"rounds":ROUNDS,
        "sign_ms_median":statistics.median(sign_ms),"verify_ms_median":statistics.median(verify_ms),
        "qc_assembly_verify_ms_median":statistics.median(certificate_ms)}
print(json.dumps(result,indent=2))
