"""Binary Merkle tree with domain-separated leaves and internal nodes."""
from .hashing import digest


def leaf_hash(data: bytes) -> bytes:
    return digest("pqchain/merkle/leaf/v1", data)


def node_hash(left: bytes, right: bytes) -> bytes:
    if len(left) != 32 or len(right) != 32:
        raise ValueError("Merkle children must be 32-byte hashes")
    return digest("pqchain/merkle/node/v1", left + right)


def merkle_root(items: list[bytes]) -> bytes:
    if not items:
        return digest("pqchain/merkle/empty/v1", b"")
    level = [leaf_hash(x) for x in items]
    while len(level) > 1:
        if len(level) % 2:
            level.append(level[-1])
        level = [node_hash(level[i], level[i + 1]) for i in range(0, len(level), 2)]
    return level[0]


def merkle_proof(items: list[bytes], index: int) -> dict[str, object]:
    """Return an inclusion proof with explicit left/right sibling positions."""
    if not items or not 0 <= index < len(items):
        raise ValueError("proof index out of range")
    level=[leaf_hash(x) for x in items]; proof=[]; cursor=index
    while len(level)>1:
        if len(level)%2: level.append(level[-1])
        sibling=cursor-1 if cursor%2 else cursor+1
        proof.append({"side":"left" if cursor%2 else "right","hash":level[sibling].hex()})
        level=[node_hash(level[i],level[i+1]) for i in range(0,len(level),2)]
        cursor//=2
    return {"index":index,"leaf_count":len(items),"siblings":proof,"root":level[0].hex()}


def verify_merkle_proof(item: bytes, proof: dict[str, object]) -> bool:
    try:
        h=leaf_hash(item)
        for sibling in proof["siblings"]:
            other=bytes.fromhex(sibling["hash"])
            if len(other)!=32: return False
            if sibling["side"]=="left": h=node_hash(other,h)
            elif sibling["side"]=="right": h=node_hash(h,other)
            else: return False
        return h.hex()==proof["root"]
    except (KeyError,TypeError,ValueError): return False
