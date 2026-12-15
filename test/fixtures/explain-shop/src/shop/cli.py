"""Command line entry: place an order from the terminal."""
import sys

from shop.orders import place_order


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 2:
        print("usage: shop <item> <quantity>")
        return 2
    receipt = place_order(args[0], int(args[1]))
    print(receipt)
    return 0
