"""Read: find the kept claims that mention a word."""
from notes.store.files import load


def recall(query):
    return [claim for claim in load() if query.lower() in claim.lower()]
