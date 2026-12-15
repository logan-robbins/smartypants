"""Writes results to a local file."""


def save(value):
    """Persist the value."""
    with open("result.txt", "w") as handle:
        handle.write(str(value))
