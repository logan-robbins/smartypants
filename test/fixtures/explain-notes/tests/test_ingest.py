from notes.engine import remember


def test_remember():
    assert "kept" in remember("a. b")
