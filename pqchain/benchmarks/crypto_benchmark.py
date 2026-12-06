"""Small reproducible local benchmark; not a network TPS claim."""
import json, platform, statistics, time
from pqchain.crypto import generate_keypair,sign,verify,provider_status

def run(algorithm="ML-DSA-65",iterations=20):
    kp=generate_keypair(algorithm); message=b"PQChain benchmark message v1"; samples=[]
    for _ in range(iterations):
        t=time.perf_counter(); sig=sign(algorithm,kp.private_key_pem,message); sign_ms=(time.perf_counter()-t)*1000
        t=time.perf_counter(); ok=verify(algorithm,kp.public_key_pem,message,sig); verify_ms=(time.perf_counter()-t)*1000
        if not ok: raise RuntimeError("signature verification failed")
        samples.append((sign_ms,verify_ms,len(sig)))
    return {"algorithm":algorithm,"iterations":iterations,"signature_bytes":samples[0][2],"sign_ms_median":statistics.median(x[0] for x in samples),"verify_ms_median":statistics.median(x[1] for x in samples),"environment":{"python":platform.python_version(),"platform":platform.platform(),"crypto":provider_status()}}
if __name__=="__main__": print(json.dumps(run(),indent=2))
