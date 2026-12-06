"""Password-encrypted local PQ key vault. Keep backups offline."""
from __future__ import annotations
import base64, json, os
from pathlib import Path
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from .crypto import generate_keypair
from .hashing import digest

class WalletError(RuntimeError): pass

def _derive(password:bytes,salt:bytes)->bytes:
    if len(password)<12: raise WalletError("Use a password of at least 12 bytes")
    return Scrypt(salt=salt,length=32,n=2**15,r=8,p=1).derive(password)

def create_wallet(path:str|Path,password:str,algorithm="ML-DSA-65"):
    kp=generate_keypair(algorithm); salt=os.urandom(16); nonce=os.urandom(12); key=_derive(password.encode(),salt)
    cipher=AESGCM(key).encrypt(nonce,kp.private_key_pem,algorithm.encode())
    address=digest("pqchain/address/v1",kp.public_key_pem).hex()
    doc={"format":1,"algorithm":algorithm,"public_key":base64.b64encode(kp.public_key_pem).decode(),"address":address,"salt":base64.b64encode(salt).decode(),"nonce":base64.b64encode(nonce).decode(),"ciphertext":base64.b64encode(cipher).decode()}
    path=Path(path); path.parent.mkdir(parents=True,exist_ok=True); path.write_text(json.dumps(doc,sort_keys=True)); path.chmod(0o600)
    return {"address":address,"algorithm":algorithm,"path":str(path)}

def unlock_wallet(path:str|Path,password:str)->bytes:
    try:
        d=json.loads(Path(path).read_text()); key=_derive(password.encode(),base64.b64decode(d["salt"]))
        return AESGCM(key).decrypt(base64.b64decode(d["nonce"]),base64.b64decode(d["ciphertext"]),d["algorithm"].encode())
    except Exception as e: raise WalletError("Wallet unlock failed") from e
