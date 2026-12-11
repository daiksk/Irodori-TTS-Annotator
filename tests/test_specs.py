from collections import Counter

import pytest

from irodori_annotator.specs import classify_description, load_spec


@pytest.fixture(scope="module")
def spec():
    return load_spec("irodori-v5")


@pytest.mark.parametrize(
    ("desc", "expected"),
    [
        ("soft breathy giggle", ("event", "laugh")),
        ("brief pause", ("pause", "pause")),
        ("breathy", ("delivery", "voice")),
        ("calm narrative tone", ("delivery", "narration")),
        ("shy", ("delivery", "emotion")),
        ("soft gasp of surprise", ("event", "breath")),
        ("laughing through speech", ("delivery", "emotion")),
        ("Sharp Gasp", ("event", "breath")),
        ("long silence", ("pause", "pause")),
        ("sniffle", ("event", "cry")),
        ("low moan", ("event", "vocal")),
        ("newsreading tone", ("delivery", "narration")),
        ("soft inhale!", ("event", "breath")),
    ],
)
def test_classify(spec, desc, expected):
    assert classify_description(desc, spec) == expected


def test_load_spec(spec):
    assert len(spec.tags) == 17425
    assert Counter(t.tier for t in spec.tags) == {1: 916, 2: 3249, 3: 13260}
    assert "emotion" in spec.categories
