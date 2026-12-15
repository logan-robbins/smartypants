"""Payments: charge an amount through the card provider."""
import uuid

FEE = 1


def charge(amount):
    if amount <= 0:
        raise ValueError("nothing to charge")
    return f"PAYMENT_MARKER-{uuid.uuid4().hex[:8]}-{amount + FEE}"
