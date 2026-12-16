"""Ingest: split a note into claims and keep them."""
from notes.settings import MAX_NOTE
from notes.store.files import save


def extract_claims(text):
    return [part.strip() for part in text.split(".") if part.strip()]


def remember(text):
    if len(text) > MAX_NOTE:
        raise ValueError("note too long")
    claims = extract_claims(text)
    save(claims)
    return f"INGEST_ENGINE_MARKER kept {len(claims)} claims"
