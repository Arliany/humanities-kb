#!/usr/bin/env python
"""P1 (v2): candidate generation for the HKB consolidation task (read-only).

Reads the live KB index (items + item-level bge-m3 vectors) and builds the
candidate-pair pool that P2 adjudicates. Five channels are unioned:

  C1 title_exact     identical normalised title, any type            (forced)
  C2 title_variant   char-bigram Jaccard >= 0.6, same type, cross-book
  C3 cosine_high     cos >= --thr, same type                        (same-referent candidates)
  C4 cosine_near     --near <= cos < --thr, same type, cross-book   (near-synonym candidates)
  C5 same_book       cos >= 0.93 OR identical title, same book      (duplicate candidates)

Templated chapter-note titles ("未识别章节结构：PDF a-b 页") are flagged
`template=true`; they are adjudicated by rule in P2, not by the model, with a
model-checked sample. Cosine is backfilled for every emitted pair.

Writes only to <out_dir>: candidates.jsonl + summary.json.
Usage: python hkb-p1-candidates.py <kb_root> <out_dir> [--thr 0.92] [--near 0.84] [--topk 12]
"""
import json
import os
import re
import sqlite3
import sys
import time
import unicodedata
from collections import defaultdict

import numpy as np

CARD_TYPES = ("concept", "chapter_note", "argument", "close_reading")
TEMPLATE_RE = re.compile(r"^未识别章节结构[:：]?\s*PDF\s*\d+\s*[-–~]\s*\d+\s*页")


def norm_title(t):
    if not t:
        return ""
    s = unicodedata.normalize("NFKC", str(t)).lower()
    s = s.replace("（", "(").replace("）", ")").replace("：", ":")
    s = re.sub(r"[\s\u3000]+", "", s)
    s = re.sub(r"[.,;:!?·…\"'`「」『』《》〈〉\[\]()【】—\-–_/\\]+$", "", s)
    return s.replace("**", "").strip()


def bigrams(s, n=2):
    s = unicodedata.normalize("NFKC", s).lower()
    s = re.sub(r"[\s（）()【】\[\]：:，,。.\-—–_\"“”'’]", "", s)
    return {s[i:i + n] for i in range(max(0, len(s) - n + 1))} if s else set()


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        raise SystemExit(2)
    kb, out_dir = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])
    args = sys.argv[3:]
    opt = {"thr": 0.92, "near": 0.84, "topk": 12, "jaccard": 0.6, "samebook_cos": 0.93}
    for i, a in enumerate(args):
        if a.startswith("--"):
            opt[a[2:]] = args[i + 1]
    thr, near_thr = float(opt["thr"]), float(opt["near"])
    topk, jac_thr, sb_cos = int(opt["topk"]), float(opt["jaccard"]), float(opt["samebook_cos"])
    os.makedirs(out_dir, exist_ok=True)

    db = sqlite3.connect(f"file:{os.path.join(kb, 'indexes', 'hkb.sqlite')}?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    cur = db.cursor()

    books = {r["book_id"]: {"title": r["title"], "discipline": r["primary_discipline"]}
             for r in cur.execute("SELECT book_id, title, primary_discipline FROM books")}
    chapters = {(r["book_id"], r["chapter_id"]): r["title"]
                for r in cur.execute("SELECT book_id, chapter_id, title FROM chapters")}

    items = {}
    for r in cur.execute("SELECT item_id, type, title, book_id, status, payload FROM items"):
        if r["type"] not in CARD_TYPES:
            continue
        p = json.loads(r["payload"])
        ev = p.get("evidence") or []
        ch_ids = p.get("chapter_ids") or []
        ch = ch_ids[0] if ch_ids else (ev[0].get("chapter_id") if ev else None)
        disc = p.get("discipline") or {}
        bid = r["book_id"]
        title = r["title"] or ""
        items[r["item_id"]] = {
            "item_id": r["item_id"],
            "type": r["type"],
            "title": title,
            "title_key": norm_title(title),
            "template": bool(TEMPLATE_RE.match(title)),
            "book_id": bid,
            "book_title": (books.get(bid) or {}).get("title"),
            "discipline": disc.get("primary") or (books.get(bid) or {}).get("discipline"),
            "chapter_id": ch,
            "chapter_title": chapters.get((bid, ch)) if ch else None,
            "status": r["status"],
            "review_status": p.get("review_status"),
            "confidence": p.get("confidence"),
            "body_preview": (p.get("body_preview") or ""),
            "anchors": [e.get("anchor_snippet") for e in ev[:3] if e.get("anchor_snippet")],
            "pages": [e.get("pdf_page") for e in ev[:3] if e.get("pdf_page")],
        }

    ids = sorted(items)
    index = {k: i for i, k in enumerate(ids)}
    print(f"items: {len(ids)}")

    vec = np.zeros((len(ids), 1024), dtype=np.float32)
    have = np.zeros(len(ids), dtype=bool)
    for r in cur.execute("SELECT owner_id, vec FROM embeddings WHERE owner_kind='item' AND model='bge-m3'"):
        if r["owner_id"] in index:
            vec[index[r["owner_id"]]] = np.frombuffer(r["vec"], dtype="<f4", count=1024)
            have[index[r["owner_id"]]] = True
    print(f"vectors: {int(have.sum())}/{len(ids)}")
    unit = vec / np.linalg.norm(vec, axis=1, keepdims=True)

    pairs = {}

    def add(i, j, channel):
        a, b = (i, j) if i < j else (j, i)
        rec = pairs.setdefault((a, b), {"a": ids[a], "b": ids[b], "channels": set()})
        rec["channels"].add(channel)

    # C1/C5-title: same normalised title
    groups = defaultdict(list)
    for iid in ids:
        if items[iid]["title_key"]:
            groups[items[iid]["title_key"]].append(iid)
    for members in groups.values():
        if len(members) < 2:
            continue
        for x in range(len(members)):
            for y in range(x + 1, len(members)):
                a, b = members[x], members[y]
                same_book = items[a]["book_id"] == items[b]["book_id"]
                add(index[a], index[b], "same_book" if same_book else "title_exact")

    # C2 title variants (cross-book, same type, non-template, both titles substantial)
    by_type = defaultdict(list)
    for iid in ids:
        if not items[iid]["template"] and len(items[iid]["title_key"]) >= 4:
            by_type[items[iid]["type"]].append(iid)
    for t, members in by_type.items():
        gram = {m: bigrams(items[m]["title"]) for m in members}
        for x in range(len(members)):
            for y in range(x + 1, len(members)):
                a, b = members[x], members[y]
                if items[a]["book_id"] == items[b]["book_id"]:
                    continue
                ga, gb = gram[a], gram[b]
                if not ga or not gb:
                    continue
                jv = len(ga & gb) / len(ga | gb)
                if jv >= jac_thr:
                    add(index[a], index[b], "title_variant")

    # C3/C4/C5-cos cosine neighbours
    n = len(ids)
    sims_cache = {}
    t0 = time.time()
    for start in range(0, n, 1024):
        stop = min(start + 1024, n)
        sims = unit[start:stop] @ unit.T
        sims[np.arange(stop - start), np.arange(start, stop)] = -1.0
        for row in range(stop - start):
            i = start + row
            s = sims[row]
            cand = np.where(s >= near_thr)[0]
            if cand.size == 0:
                continue
            if cand.size > topk:
                cand = cand[np.argpartition(s[cand], -topk)[-topk:]]
            for j in cand:
                j = int(j)
                if items[ids[i]]["type"] != items[ids[j]]["type"]:
                    continue
                cos = float(s[j])
                same_book = items[ids[i]]["book_id"] == items[ids[j]]["book_id"]
                if same_book:
                    if cos >= sb_cos:
                        add(i, j, "same_book")
                    continue
                if cos >= thr:
                    add(i, j, "cosine_high")
                else:
                    add(i, j, "cosine_near")

    print(f"cosine pass {time.time() - t0:.1f}s")

    # backfill exact cosine for every pair; assign adjudication wave/band
    rows = []
    for (a, b), rec in pairs.items():
        cos = float(unit[a] @ unit[b])
        A, B = items[rec["a"]], items[rec["b"]]
        chans = set(rec["channels"])
        same_book = A["book_id"] == B["book_id"]
        if same_book:
            band = "same_book"
        elif chans & {"title_exact", "title_variant"}:
            band = "title"
        elif cos >= thr:
            band = "cos>=0.92"
        elif cos >= 0.86:
            band = "cos0.86-0.92"
        else:
            band = "cos0.82-0.86"
        rows.append({
            "pair_id": f"p_{rec['a']}__{rec['b']}",
            "channels": sorted(chans),
            "band": band,
            "wave": 1 if band in ("title", "same_book", "cos>=0.92", "cos0.86-0.92") else 2,
            "cos": round(cos, 4),
            "same_book": same_book,
            "same_title": A["title_key"] == B["title_key"],
            "template_pair": A["template"] and B["template"],
            "a": A,
            "b": B,
        })
    band_order = {"title": 0, "cos>=0.92": 1, "cos0.86-0.92": 2, "cos0.82-0.86": 3, "same_book": 4}
    rows.sort(key=lambda r: (band_order[r["band"]], -r["cos"]))

    with open(os.path.join(out_dir, "candidates.jsonl"), "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    def count(pred):
        return sum(1 for r in rows if pred(r))

    substantive = [r for r in rows if not r["template_pair"]]
    tp = defaultdict(int)
    for r in substantive:
        tp["+".join(sorted({r["a"]["type"], r["b"]["type"]}))] += 1

    summary = {
        "generated_at": time.strftime("%Y%m%dT%H%M%S"),
        "kb": kb,
        "params": {"thr": thr, "near_thr": near_thr, "topk": topk, "jaccard": jac_thr,
                   "samebook_cos": sb_cos, "dim": 1024, "types": list(CARD_TYPES)},
        "items": len(ids),
        "vectors_present": int(have.sum()),
        "pairs_total": len(rows),
        "pairs_any_channel": {ch: count(lambda r, ch=ch: ch in r["channels"])
                              for ch in ("title_exact", "title_variant", "cosine_high", "cosine_near", "same_book")},
        "template_pairs": count(lambda r: r["template_pair"]),
        "substantive_pairs": len(substantive),
        "substantive_by_wave": {str(w): count(lambda r, w=w: (not r["template_pair"]) and r["wave"] == w) for w in (1, 2)},
        "substantive_by_band": {b: count(lambda r, b=b: (not r["template_pair"]) and r["band"] == b) for b in band_order},
        "substantive_by_type_pair": dict(sorted(tp.items(), key=lambda kv: -kv[1])),
        "same_book_pairs": count(lambda r: r["same_book"]),
        "missing_vectors": [ids[i] for i in np.where(~have)[0]][:20],
        "output": os.path.join(out_dir, "candidates.jsonl"),
    }
    with open(os.path.join(out_dir, "summary.json"), "w", encoding="utf-8") as fh:
        json.dump(summary, fh, ensure_ascii=False, indent=2)
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
