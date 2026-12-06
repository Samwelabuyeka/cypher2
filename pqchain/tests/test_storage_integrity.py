from pqchain.storage import ChainDB
from pqchain.chain import Chain

def test_genesis_integrity(tmp_path):
    db=ChainDB(tmp_path/"c.db"); Chain(db,"integrity",{"alice":5})
    assert db.verify_integrity()["valid"]
    db.close()
