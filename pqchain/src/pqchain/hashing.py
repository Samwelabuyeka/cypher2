"""Domain-separated hashing primitives for prototype data structures."""
from hashlib import sha3_256


def digest(domain: str, payload: bytes) -> bytes:
    if not domain or not domain.isascii():
        raise ValueError("domain must be non-empty ASCII")
    d = domain.encode("ascii")
    return sha3_256(len(d).to_bytes(2, "big") + d + len(payload).to_bytes(8, "big") + payload).digest()
