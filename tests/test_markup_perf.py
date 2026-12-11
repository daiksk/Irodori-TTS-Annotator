"""4,096 文字の文書で tokenize + lint が 20 ms 以内（緩い確認）。"""

import time

from irodori_annotator.markup import lint, tokenize
from irodori_annotator.specs import load_spec


def test_tokenize_and_lint_speed():
    spec = load_spec("irodori-v5")
    unit = "[calm, soft]今日は<emphasis>いい天気</emphasis>ですね。[brief pause]さて、[laugh]始めましょう。<soft>ささやき"
    text = (unit * (4096 // len(unit) + 1))[:4096]
    assert len(text) == 4096
    best = float("inf")
    for _ in range(5):
        t0 = time.perf_counter()
        tokenize(text, spec)
        lint(text, spec)
        best = min(best, time.perf_counter() - t0)
    assert best < 0.020, f"{best * 1000:.1f} ms"
