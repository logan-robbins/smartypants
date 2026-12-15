"""Orders: check a request, charge for it, and keep the record."""
from shop.payments import charge

MAX_QUANTITY = 10
PRICES = {"tea": 4, "cake": 6}
ORDERS = []


def place_order(item, quantity):
    if item not in PRICES:
        raise ValueError(f"unknown item {item}")
    if quantity < 1 or quantity > MAX_QUANTITY:
        raise ValueError("quantity must be between 1 and 10")
    total = PRICES[item] * quantity
    payment = charge(total)
    ORDERS.append({"item": item, "quantity": quantity, "payment": payment})
    return f"ORDER_ENGINE_MARKER {item} x{quantity} paid {payment}"
