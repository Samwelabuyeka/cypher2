import pytest
from pqchain.encoding import canonical_json
from pqchain.merkle import merkle_root
from pqchain.transaction import Transaction
from pqchain.state import LedgerState
from pqchain.consensus import ConsensusEngine, ConsensusNotConfigured
from pqchain.crypto import require_pq_provider, CryptoUnavailable


def tx(nonce=0, amount=10, expires=100):
    return Transaction("test-chain", "alice", "bob", amount, nonce, expires,
                       "ML-DSA-65", "pk", "signature-placeholder")


def test_canonical_json_order_independent():
    assert canonical_json({"b": 2, "a": 1}) == canonical_json({"a": 1, "b": 2})


def test_float_rejected():
    with pytest.raises(TypeError):
        canonical_json({"amount": 0.1})


def test_merkle_order_sensitive():
    assert merkle_root([b"a", b"b"]) != merkle_root([b"b", b"a"])


def test_transaction_domain_and_chain_binding():
    a = tx().signing_payload()
    b = Transaction("other-chain", "alice", "bob", 10, 0, 100, "ML-DSA-65", "pk", "sig").signing_payload()
    assert a != b


def test_reject_nonpositive_amount():
    with pytest.raises(ValueError):
        tx(amount=0)


def test_ledger_transfer_and_replay_protection():
    state = LedgerState({"alice": 20, "bob": 0})
    state.apply(tx(), now=1, signature_valid=True)
    assert state.balances == {"alice": 10, "bob": 10}
    with pytest.raises(ValueError, match="nonce"):
        state.apply(tx(), now=1, signature_valid=True)


def test_invalid_signature_does_not_mutate_state():
    state = LedgerState({"alice": 20})
    with pytest.raises(ValueError, match="signature"):
        state.apply(tx(), now=1, signature_valid=False)
    assert state.balances["alice"] == 20


def test_expiry_and_insufficient_funds():
    with pytest.raises(ValueError, match="expired"):
        LedgerState({"alice": 20}).apply(tx(), now=101, signature_valid=True)
    with pytest.raises(ValueError, match="insufficient"):
        LedgerState({"alice": 2}).apply(tx(), now=1, signature_valid=True)


def test_consensus_fails_closed():
    with pytest.raises(ConsensusNotConfigured):
        ConsensusEngine().propose(object())
