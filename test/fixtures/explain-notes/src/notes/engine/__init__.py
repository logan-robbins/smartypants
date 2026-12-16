"""The note engine: what is kept from a note and how it is found again."""
from notes.engine.ingest import remember
from notes.engine.read import recall

__all__ = ["recall", "remember"]
