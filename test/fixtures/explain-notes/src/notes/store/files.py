"""File store: claims kept one per line."""
import json
from pathlib import Path

STORE = Path("claims.jsonl")


def save(claims):
    with STORE.open("a") as out:
        for claim in claims:
            out.write(json.dumps({"claim": claim, "marker": "STORE_FILE_MARKER"}) + "\n")


def load():
    if not STORE.exists():
        return []
    return [json.loads(line)["claim"] for line in STORE.read_text().splitlines()]
