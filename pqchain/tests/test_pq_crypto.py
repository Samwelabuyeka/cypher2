import pytest
from pqchain.crypto import generate_keypair, generate_kem_keypair, sign, verify, provider_status, kem_encapsulate, kem_decapsulate

pytestmark = pytest.mark.skipif(not provider_status()["available"], reason="OpenSSL PQ provider unavailable")

def test_ml_dsa_sign_verify_and_tamper():
    kp=generate_keypair("ML-DSA-65")
    sig=sign(kp.algorithm,kp.private_key_pem,b"pqchain test vector")
    assert verify(kp.algorithm,kp.public_key_pem,b"pqchain test vector",sig)
    assert not verify(kp.algorithm,kp.public_key_pem,b"tampered",sig)
    assert not verify(kp.algorithm,kp.public_key_pem,b"pqchain test vector",sig[:-1]+bytes([sig[-1]^1]))

def test_slh_dsa_sign_verify():
    kp=generate_keypair("SLH-DSA-SHA2-128s")
    sig=sign(kp.algorithm,kp.private_key_pem,b"stateless hash based signature")
    assert verify(kp.algorithm,kp.public_key_pem,b"stateless hash based signature",sig)

def test_ml_kem_round_trip():
    kp=generate_kem_keypair("ML-KEM-768")
    ct,ss1=kem_encapsulate("ML-KEM-768",kp.public_key_pem)
    ss2=kem_decapsulate("ML-KEM-768",kp.private_key_pem,ct)
    assert ss1==ss2
