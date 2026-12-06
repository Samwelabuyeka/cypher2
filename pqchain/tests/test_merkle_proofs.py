from pqchain.merkle import merkle_root,merkle_proof,verify_merkle_proof

def test_merkle_proof_all_leaves_odd_tree():
    items=[b"a",b"b",b"c",b"d",b"e"]
    root=merkle_root(items).hex()
    for i,item in enumerate(items):
        proof=merkle_proof(items,i)
        assert proof["root"]==root
        assert verify_merkle_proof(item,proof)
        assert not verify_merkle_proof(item+b"x",proof)
