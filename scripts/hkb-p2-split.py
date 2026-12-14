#!/usr/bin/env python
"""P2 prep: split P1 substantive pairs into adjudication batches + rule-check sample.

Lean prompt format: no cosine in the batch (it must not anchor the judge), short
book/chapter labels, definition excerpt only.

Reads <p1_dir>/candidates.jsonl, writes into <out_dir>:
  batches/batch-XX.jsonl   substantive pairs, --size per batch, wave-ordered
  rule-sample.jsonl        stratified random template-title pairs (rule precision check)
  manifest.json            batch inventory
"""
import json
import os
import random
import re
import sys
from collections import defaultdict

p1_dir, out_dir = sys.argv[1], sys.argv[2]
size = int(sys.argv[3]) if len(sys.argv) > 3 else 32
os.makedirs(os.path.join(out_dir, "batches"), exist_ok=True)

rows = [json.loads(l) for l in open(os.path.join(p1_dir, "candidates.jsonl"), encoding="utf-8")]
sub = [r for r in rows if not r["template_pair"]]
tmpl = [r for r in rows if r["template_pair"]]


def definition(text, limit=230):
    t = re.sub(r"^#{1,6}\s*", "", text or "")
    t = re.sub(r"\s+", " ", t).strip()
    return t[:limit]


def short(s, n=34):
    return (s or "")[:n]


def compact(r, preview=230, anchors=1):
    def card(c):
        return {
            "id": c["item_id"],
            "type": c["type"],
            "title": c["title"],
            "book": short(c["book_title"]),
            "discipline": c["discipline"],
            "chapter": short(c["chapter_title"], 26),
            "status": c["review_status"],
            "definition": definition(c["body_preview"], preview),
            "anchors": [a[:50] for a in (c["anchors"] or [])[:anchors]],
        }
    rec = {
        "pair_id": r["pair_id"],
        "same_book": r["same_book"],
        "same_title": r["same_title"],
        "A": card(r["a"]),
        "B": card(r["b"]),
    }
    return rec


sub.sort(key=lambda r: (r["wave"], -r["cos"]))
batches = []
for i in range(0, len(sub), size):
    chunk = sub[i:i + size]
    bare = f"batch-{len(batches) + 1:02d}.jsonl"
    with open(os.path.join(out_dir, "batches", bare), "w", encoding="utf-8") as fh:
        for r in chunk:
            fh.write(json.dumps(compact(r), ensure_ascii=False) + "\n")
    batches.append({"file": bare, "pairs": len(chunk),
                    "waves": sorted({r["wave"] for r in chunk}),
                    "bands": sorted({r["band"] for r in chunk}),
                    "pair_ids": [r["pair_id"] for r in chunk]})

rng = random.Random(20261205)
by_book = defaultdict(list)
for r in tmpl:
    by_book[r["a"]["book_id"]].append(r)
sample = []
books = sorted(by_book)
while len(sample) < 40 and any(by_book[b] for b in books):
    for b in books:
        if by_book[b] and len(sample) < 40:
            sample.append(by_book[b].pop(rng.randrange(len(by_book[b]))))
with open(os.path.join(out_dir, "rule-sample.jsonl"), "w", encoding="utf-8") as fh:
    for r in sample:
        fh.write(json.dumps(compact(r, preview=180, anchors=0), ensure_ascii=False) + "\n")

manifest = {
    "source": os.path.join(p1_dir, "candidates.jsonl"),
    "substantive_pairs": len(sub),
    "template_pairs": len(tmpl),
    "batch_size": size,
    "batches": batches,
    "rule_sample": len(sample),
    "generated_at": __import__("time").strftime("%Y%m%dT%H%M%S"),
}
with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8") as fh:
    json.dump(manifest, fh, ensure_ascii=False, indent=2)
sizes = [os.path.getsize(os.path.join(out_dir, "batches", b["file"])) for b in batches]
print(json.dumps({"substantive_pairs": len(sub), "template_pairs": len(tmpl), "batches": len(batches),
                  "batch_sizes_bytes": [min(sizes), max(sizes)], "rule_sample": len(sample)}, ensure_ascii=False))
