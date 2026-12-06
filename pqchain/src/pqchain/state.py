"""Deterministic account-state transition model for testing."""
from dataclasses import dataclass, field
from .transaction import Transaction


@dataclass
class LedgerState:
    balances: dict[str, int] = field(default_factory=dict)
    nonces: dict[str, int] = field(default_factory=dict)

    def apply(self, tx: Transaction, *, now: int, signature_valid: bool) -> None:
        if not signature_valid:
            raise ValueError("invalid transaction signature")
        if now > tx.expires_at:
            raise ValueError("transaction expired")
        expected = self.nonces.get(tx.sender, 0)
        if tx.nonce != expected:
            raise ValueError("invalid or replayed nonce")
        balance = self.balances.get(tx.sender, 0)
        if balance < tx.amount:
            raise ValueError("insufficient balance")
        if self.balances.get(tx.recipient, 0) > 2**63 - 1 - tx.amount:
            raise OverflowError("recipient balance overflow")
        self.balances[tx.sender] = balance - tx.amount
        self.balances[tx.recipient] = self.balances.get(tx.recipient, 0) + tx.amount
        self.nonces[tx.sender] = expected + 1
