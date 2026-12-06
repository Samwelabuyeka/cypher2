"""Independent end-to-end smoke test of pqchain: real PQ keys, real signatures,
real ledger, real 4-validator BFT finality. No mocks."""
import os, sys, time, shutil, json, tempfile
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
from pqchain.crypto import provider_status, generate_keypair
from pqchain import transaction as txmod
from pqchain.transaction import Transaction
from pqchain.storage import ChainDB
from pqchain.chain import Chain
from pqchain.validators import Validator, ValidatorSet
from pqchain.consensus import Vote, QuorumCertificate, RoundState
from pqchain.finality import FinalizedBlockImporter

tmp = tempfile.mkdtemp(prefix="pqsmoke-")
out = {}
try:
    st = provider_status()
    out["openssl"] = st.get("openssl_version", st.get("version"))
    out["sig_algos"] = len(st.get("signatures", st.get("algorithms", [])))
    print("[1] provider:", json.dumps(st)[:400])

    # --- wallets (real ML-DSA-65) ---
    t0=time.time()
    a = generate_keypair("ML-DSA-65")
    b = generate_keypair("ML-DSA-65")
    out["keygen_ms"] = round((time.time()-t0)*1000/2, 2)

    db_path = os.path.join(tmp, "n.sqlite3")
    db = ChainDB(db_path); db.bind_chain_id("cypher-testnet-1")
    addr_a = txmod.Transaction(chain_id="cypher-testnet-1", sender="0"*64, recipient="0"*64,
        amount=1, nonce=0, expires_at=1, algorithm="ML-DSA-65",
        public_key=a.public_key_pem.decode() if isinstance(a.public_key_pem, bytes) else a.public_key_pem).address()
    # genesis: fund A (must be passed to Chain so the genesis block includes it)
    chain = Chain(db, "cypher-testnet-1", genesis={addr_a: 1_000_000})
    out["genesis_balance"] = db.account(addr_a)["balance"]

    # --- build + sign a transaction ---
    def make_tx(kp, sender_addr, recipient, amount, nonce):
        t = Transaction(chain_id="cypher-testnet-1", sender=sender_addr, recipient=recipient,
                        amount=amount, nonce=nonce, expires_at=int(time.time())+3600,
                        algorithm="ML-DSA-65",
                        public_key=kp.public_key_pem.decode())
        payload = t.signing_payload()
        from pqchain.crypto import sign
        sig = sign("ML-DSA-65", kp.private_key_pem, payload)
        import base64
        return Transaction(chain_id=t.chain_id, sender=t.sender, recipient=t.recipient, amount=t.amount,
                           nonce=t.nonce, expires_at=t.expires_at, algorithm=t.algorithm,
                           public_key=t.public_key, signature=base64.b64encode(sig).decode())

    tx = make_tx(a, addr_a, "f"*64, 1000, 0)
    out["sig_verify"] = tx.verify_signature()
    txid = chain.submit(tx)
    out["txid"] = txid[:16]

    # --- tamper test: flip amount, must fail ---
    bad = Transaction(chain_id=tx.chain_id, sender=tx.sender, recipient=tx.recipient, amount=9999,
                      nonce=tx.nonce, expires_at=tx.expires_at, algorithm=tx.algorithm,
                      public_key=tx.public_key, signature=tx.signature)
    out["tamper_rejected"] = (bad.verify_signature() is False)

    # --- dev block production + integrity ---
    blk = chain.produce_dev_block()
    out["height"] = db.height()
    out["integrity"] = db.verify_integrity()
    out["balance_after"] = db.account(addr_a)["balance"]
    out["recipient_after"] = db.account("f"*64)["balance"]

    # --- 4-validator BFT finality (real PQ-signed votes) ---
    keys = [generate_keypair("ML-DSA-65") for _ in range(4)]
    vals = tuple(Validator(f"v{i}", "ML-DSA-65", k.public_key_pem, 1) for i,k in enumerate(keys))
    vset = ValidatorSet(0, vals)
    h = db.height() + 1
    bh = "ab"*32
    rs = RoundState("cypher-testnet-1", h, vset)
    rs.set_proposal(bh)
    t0=time.time()
    prevotes = [Vote.create(chain_id="cypher-testnet-1", height=h, round=0, step="prevote",
                            block_hash=bh, validator_id=f"v{i}", algorithm="ML-DSA-65",
                            private_key_pem=k.private_key_pem) for i,k in enumerate(keys)]
    qc_prev = None
    for v in prevotes:
        c = rs.add_vote(v)
        if c: qc_prev = c
    out["prevote_qc"] = bool(qc_prev and qc_prev.verify(vset, "cypher-testnet-1"))
    precommits = [Vote.create(chain_id="cypher-testnet-1", height=h, round=0, step="precommit",
                              block_hash=bh, validator_id=f"v{i}", algorithm="ML-DSA-65",
                              private_key_pem=k.private_key_pem) for i,k in enumerate(keys)]
    qc_com = None
    for v in precommits:
        if rs.committed_hash: break   # height committed; further votes are correctly rejected
        c = rs.add_vote(v)
        if c: qc_com = c
    out["commit_qc"] = bool(qc_com and qc_com.verify(vset, "cypher-testnet-1"))
    out["finality_ms"] = round((time.time()-t0)*1000, 1)

    # --- 3-of-4 (not > 2/3 of 4 = 3) must still pass; 2-of-4 must FAIL ---
    sub = QuorumCertificate("cypher-testnet-1", h, 0, "precommit", bh, vset.set_hash, tuple(precommits[:2]))
    out["2of4_rejected"] = (sub.verify(vset, "cypher-testnet-1") is False)
    three = QuorumCertificate("cypher-testnet-1", h, 0, "precommit", bh, vset.set_hash, tuple(precommits[:3]))
    out["3of4_accepted"] = (three.verify(vset, "cypher-testnet-1") is True)

    # --- cross-chain replay must fail ---
    out["crosschain_rejected"] = (Vote(chain_id="other-chain", height=h, round=0, step="precommit",
        block_hash=bh, validator_id="v0", algorithm="ML-DSA-65", signature=precommits[0].signature)
        .verify(vset, "cypher-testnet-1") is False)

    print(json.dumps(out, indent=2))
finally:
    shutil.rmtree(tmp, ignore_errors=True)
