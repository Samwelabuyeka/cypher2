"""Post-quantum cryptography via the OpenSSL 3.5+ default provider.

Private keys are PEM; callers must protect them. No classical fallback.
"""
from __future__ import annotations
import os, shutil, subprocess, tempfile
from dataclasses import dataclass
from pathlib import Path

class CryptoUnavailable(RuntimeError): pass
class CryptoError(RuntimeError): pass

SIGNATURES = {"ML-DSA-44", "ML-DSA-65", "ML-DSA-87", "SLH-DSA-SHA2-128s", "SLH-DSA-SHA2-128f", "SLH-DSA-SHA2-192s", "SLH-DSA-SHA2-192f", "SLH-DSA-SHA2-256s", "SLH-DSA-SHA2-256f", "SLH-DSA-SHAKE-128s", "SLH-DSA-SHAKE-128f", "SLH-DSA-SHAKE-192s", "SLH-DSA-SHAKE-192f", "SLH-DSA-SHAKE-256s", "SLH-DSA-SHAKE-256f"}
KEMS = {"ML-KEM-512", "ML-KEM-768", "ML-KEM-1024"}
@dataclass(frozen=True)
class KeyPair:
    algorithm: str
    private_key_pem: bytes
    public_key_pem: bytes

def _openssl() -> str:
    exe=shutil.which("openssl")
    if not exe: raise CryptoUnavailable("OpenSSL 3.5+ is required; no fallback is permitted")
    v=subprocess.run([exe,"version"],capture_output=True,text=True,check=True).stdout.strip()
    try: major,minor=map(int,v.split()[1].split('.')[:2])
    except Exception: raise CryptoUnavailable(f"Cannot parse OpenSSL version: {v}")
    if (major,minor)<(3,5): raise CryptoUnavailable(f"OpenSSL 3.5+ required; found {v}")
    return exe

def provider_status() -> dict[str, object]:
    try:
        exe=_openssl(); out=subprocess.run([exe,"list","-public-key-algorithms"],capture_output=True,text=True,check=True).stdout
        found=sorted(a for a in SIGNATURES|KEMS if a in out)
        return {"available":bool(found),"provider":"OpenSSL default provider","openssl":subprocess.run([exe,"version"],capture_output=True,text=True).stdout.strip(),"algorithms":found,"reason":"" if found else "No supported PQ algorithms exposed by provider"}
    except Exception as e: return {"available":False,"provider":None,"algorithms":[],"reason":str(e)}

def generate_keypair(algorithm: str="ML-DSA-65") -> KeyPair:
    if algorithm not in SIGNATURES: raise ValueError("unsupported signature algorithm")
    exe=_openssl()
    with tempfile.TemporaryDirectory() as td:
        sk=Path(td)/"private.pem"; pk=Path(td)/"public.pem"
        r=subprocess.run([exe,"genpkey","-algorithm",algorithm,"-out",str(sk)],capture_output=True)
        if r.returncode: raise CryptoUnavailable(r.stderr.decode(errors="replace"))
        r=subprocess.run([exe,"pkey","-in",str(sk),"-pubout","-out",str(pk)],capture_output=True)
        if r.returncode: raise CryptoError(r.stderr.decode(errors="replace"))
        return KeyPair(algorithm,sk.read_bytes(),pk.read_bytes())

def sign(algorithm: str, private_key_pem: bytes, message: bytes) -> bytes:
    if algorithm not in SIGNATURES: raise ValueError("unsupported signature algorithm")
    exe=_openssl()
    with tempfile.TemporaryDirectory() as td:
        sk=Path(td)/"sk.pem"; msg=Path(td)/"msg"; sig=Path(td)/"sig"
        sk.write_bytes(private_key_pem); sk.chmod(0o600); msg.write_bytes(message)
        r=subprocess.run([exe,"pkeyutl","-sign","-inkey",str(sk),"-rawin","-in",str(msg),"-out",str(sig)],capture_output=True)
        if r.returncode: raise CryptoError(r.stderr.decode(errors="replace"))
        return sig.read_bytes()

def verify(algorithm: str, public_key_pem: bytes, message: bytes, signature: bytes) -> bool:
    if algorithm not in SIGNATURES: return False
    exe=_openssl()
    with tempfile.TemporaryDirectory() as td:
        pk=Path(td)/"pk.pem"; msg=Path(td)/"msg"; sig=Path(td)/"sig"
        pk.write_bytes(public_key_pem); msg.write_bytes(message); sig.write_bytes(signature)
        r=subprocess.run([exe,"pkeyutl","-verify","-pubin","-inkey",str(pk),"-rawin","-in",str(msg),"-sigfile",str(sig)],capture_output=True)
        return r.returncode==0

def kem_encapsulate(algorithm: str, public_key_pem: bytes) -> tuple[bytes,bytes]:
    if algorithm not in KEMS: raise ValueError("unsupported KEM")
    exe=_openssl()
    with tempfile.TemporaryDirectory() as td:
        pk=Path(td)/"pk.pem"; ct=Path(td)/"ct.der"; ss=Path(td)/"secret.bin"; pk.write_bytes(public_key_pem)
        r=subprocess.run([exe,"pkeyutl","-encap","-inkey",str(pk),"-pubin","-out",str(ct),"-secret",str(ss)],capture_output=True)
        if r.returncode: raise CryptoError(r.stderr.decode(errors="replace"))
        return ct.read_bytes(),ss.read_bytes()

def kem_decapsulate(algorithm: str, private_key_pem: bytes, ciphertext: bytes) -> bytes:
    if algorithm not in KEMS: raise ValueError("unsupported KEM")
    exe=_openssl()
    with tempfile.TemporaryDirectory() as td:
        sk=Path(td)/"sk.pem"; ct=Path(td)/"ct.der"; ss=Path(td)/"secret.bin"; sk.write_bytes(private_key_pem); sk.chmod(0o600); ct.write_bytes(ciphertext)
        r=subprocess.run([exe,"pkeyutl","-decap","-inkey",str(sk),"-in",str(ct),"-secret",str(ss)],capture_output=True)
        if r.returncode: raise CryptoError(r.stderr.decode(errors="replace"))
        return ss.read_bytes()

def require_pq_provider() -> None:
    status=provider_status()
    if not status["available"]:
        raise CryptoUnavailable(str(status["reason"]))

@dataclass(frozen=True)
class KEMKeyPair:
    algorithm: str
    private_key_pem: bytes
    public_key_pem: bytes

def generate_kem_keypair(algorithm: str="ML-KEM-768") -> KEMKeyPair:
    if algorithm not in KEMS: raise ValueError("unsupported KEM algorithm")
    exe=_openssl()
    with tempfile.TemporaryDirectory() as td:
        sk=Path(td)/"private.pem"; pk=Path(td)/"public.pem"
        r=subprocess.run([exe,"genpkey","-algorithm",algorithm,"-out",str(sk)],capture_output=True)
        if r.returncode: raise CryptoUnavailable(r.stderr.decode(errors="replace"))
        r=subprocess.run([exe,"pkey","-in",str(sk),"-pubout","-out",str(pk)],capture_output=True)
        if r.returncode: raise CryptoError(r.stderr.decode(errors="replace"))
        return KEMKeyPair(algorithm,sk.read_bytes(),pk.read_bytes())
