import time
import pytest
from pqchain.crypto import generate_keypair
from pqchain.wallet import create_wallet, unlock_wallet, WalletError
from pqchain.transaction import Transaction
from pqchain.storage import ChainDB
from pqchain.chain import Chain, ChainError

def make_tx(chain,sender,recipient,amount,nonce,sk,pk):
    import base64
    tx=Transaction(chain,"placeholder",recipient,amount,nonce,int(time.time())+300,"ML-DSA-65",pk.decode())
    # derive address from public key using the same public derivation as wallet
    from pqchain.hashing import digest
    address=digest("pqchain/address/v1",pk).hex()
    tx=Transaction(chain,address,recipient,amount,nonce,int(time.time())+300,"ML-DSA-65",pk.decode())
    return tx.signed(sk)

def test_wallet_encrypts_and_unlocks(tmp_path):
    path=tmp_path/"wallet.json"
    result=create_wallet(path,"correct horse battery staple")
    assert path.stat().st_mode & 0o777 == 0o600
    assert unlock_wallet(path,"correct horse battery staple").startswith(b"-----BEGIN")
    with pytest.raises(WalletError): unlock_wallet(path,"wrong password")

def test_chain_signed_transfer_and_replay_rejection(tmp_path):
    kp=generate_keypair("ML-DSA-65")
    from pqchain.hashing import digest
    sender=digest("pqchain/address/v1",kp.public_key_pem).hex()
    recipient="recipient-address"
    db=ChainDB(tmp_path/"chain.db"); chain=Chain(db,"unit-test",{sender:100})
    tx=Transaction("unit-test",sender,recipient,25,0,int(time.time())+300,"ML-DSA-65",kp.public_key_pem.decode()).signed(kp.private_key_pem)
    chain.submit(tx); block=chain.produce_dev_block(now=int(time.time()))
    assert len(block["transactions"])==1
    assert db.account(sender)=={"balance":75,"nonce":1}
    assert db.account(recipient)=={"balance":25,"nonce":0}
    with pytest.raises(ChainError): chain.submit(tx)
    db.close()

def test_wrong_chain_rejected(tmp_path):
    kp=generate_keypair("ML-DSA-65")
    from pqchain.hashing import digest
    sender=digest("pqchain/address/v1",kp.public_key_pem).hex()
    db=ChainDB(tmp_path/"chain.db"); chain=Chain(db,"one",{sender:50})
    tx=Transaction("two",sender,"r",1,0,int(time.time())+30,"ML-DSA-65",kp.public_key_pem.decode()).signed(kp.private_key_pem)
    with pytest.raises(ChainError): chain.submit(tx)
    db.close()

def test_sender_must_match_signing_key(tmp_path):
    kp=generate_keypair("ML-DSA-65")
    tx=Transaction("chain","not-the-key-owner","receiver",1,0,int(time.time())+60,"ML-DSA-65",kp.public_key_pem.decode()).signed(kp.private_key_pem)
    assert not tx.verify_signature()


def test_storage_rejects_forged_state_updates(tmp_path):
    kp=generate_keypair("ML-DSA-65")
    from pqchain.hashing import digest
    sender=digest("pqchain/address/v1",kp.public_key_pem).hex()
    db=ChainDB(tmp_path/"chain.db"); chain=Chain(db,"state-test",{sender:20})
    tx=Transaction("state-test",sender,"receiver",5,0,int(time.time())+60,"ML-DSA-65",kp.public_key_pem.decode()).signed(kp.private_key_pem)
    chain.submit(tx); block=chain.produce_dev_block()
    block["state_updates"]=[[sender,0,99]]
    from pqchain.encoding import canonical_json
    from pqchain.hashing import digest
    block["hash"]=digest("pqchain/block/v1",canonical_json({k:v for k,v in block.items() if k!="hash"})).hex()
    # A fresh DB with the same genesis attempts to accept a proposer-crafted block.
    db2=ChainDB(tmp_path/"other.db"); db2.add_genesis({sender:20})
    with pytest.raises(ValueError,match="state transition"):
        db2.add_block(block)
    db.close(); db2.close()
