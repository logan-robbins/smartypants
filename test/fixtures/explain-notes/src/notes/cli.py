"""Command line entry: remember a note or recall notes from the terminal."""
import sys

from notes.engine import recall, remember


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 2 or args[0] not in ("remember", "recall"):
        print("usage: notes remember|recall <text>")
        return 2
    if args[0] == "remember":
        print(remember(args[1]))
    else:
        print(recall(args[1]))
    return 0
