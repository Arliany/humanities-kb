#!/usr/bin/env python
"""P3 planner: turn P1 candidates + P2 verdicts into a landing plan (read-only).

Outputs into <out_dir>:
  adjudication.jsonl   every candidate pair with its adjudication (model or rule)
  relations-plan.jsonl relations to write (same_as / distinction / supports / component_of / compares_with)
  merges-plan.jsonl    same-book duplicate merges (trash + merged_into)
  review-plan.jsonl    same-book same-concept pairs that are NOT safe to merge
  summary.json         counts + sanity checks

Nothing is written to the KB here.
"""
import json
import os
import sqlite3
import sys
from collections import Counter, defaultdict

kb = sys.argv[1]
p1_dir = sys.argv[2]
p2_dir = sys.argv[3]
out_dir = sys.argv[4]
os.makedirs(out_dir, exist_ok=True)

items, evidence = {}, {}
db = sqlite3.connect(f"file:{os.path.join(kb, 'indexes', 'hkb.sqlite')}?mode=ro", uri=True)
db.row_factory = sqlite3.Row
for r in db.execute("SELECT item_id, type, title, book_id, status, payload, updated_at FROM items"):
    p = json.loads(r["payload"])
    items[r["item_id"]] = {
        "type": r["type"], "title": r["title"], "book_id": r["book_id"],
        "book_ids": p.get("book_ids") or [], "status": r["status"],
        "review_status": p.get("review_status"), "updated_at": r["updated_at"],
        "body_len": len(p.get("body_preview") or ""),
    }
    ev = []
    for e in (p.get("evidence") or [])[:3]:
        ev.append({k: e.get(k) for k in ("book_id", "chapter_id", "pdf_page", "printed_page", "edition", "anchor_snippet") if e.get(k) is not None})
    evidence[r["item_id"]] = ev

pairs = {}
for line in open(os.path.join(p1_dir, "candidates.jsonl"), encoding="utf-8"):
    r = json.loads(line)
    pairs[r["pair_id"]] = r

verdicts = {}
for name in os.listdir(os.path.join(p2_dir, "verdicts")):
    if not name.endswith(".json"):
        continue
    d = json.load(open(os.path.join(p2_dir, "verdicts", name), encoding="utf-8"))
    for v in d["verdicts"]:
        verdicts[v["pair_id"]] = {**v, "method": "model:deepseek-flash", "batch": d.get("batch")}

rule_sample = {}
rs_path = os.path.join(p2_dir, "rule-sample-verdicts.json")
if os.path.exists(rs_path):
    d = json.load(open(rs_path, encoding="utf-8"))
    rule_sample = {v["pair_id"]: v for v in d["verdicts"]}

REL = {"same_as", "distinction", "supports", "component_of", "compares_with"}
adjudication, relations, merges, review = [], [], [], []
problems = []

for pid, p in pairs.items():
    a, b = p["a"], p["b"]
    v = verdicts.get(pid)
    if p["template_pair"]:
        row = {"pair_id": pid, "method": "rule:template_title", "verdict": "unrelated",
               "relation": "none", "from": "", "confidence": "medium",
               "rationale": "两条均为「未识别章节结构：PDF a-b 页」页块笔记，来自不同书的页块，不构成同一处文本或同指概念。"}
        if pid in rule_sample:
            row["rule_sample_check"] = {"verdict": rule_sample[pid]["verdict"], "rationale": rule_sample[pid]["rationale"]}
        adjudication.append({**row, "same_book": p["same_book"], "cos": p["cos"],
                             "a": a["item_id"], "b": b["item_id"], "a_title": a["title"], "b_title": b["title"]})
        continue
    if v is None:
        problems.append({"pair_id": pid, "why": "no verdict"})
        continue

    verdict, relation, conf, why = v["verdict"], v.get("relation"), v.get("confidence", "low"), v.get("rationale", "")
    nfrom = v.get("from") or ""
    adjudication.append({"pair_id": pid, "method": v["method"], "verdict": verdict,
                         "relation": relation, "from": nfrom, "merge_safe": bool(v.get("merge_safe")),
                         "confidence": conf, "rationale": why, "band": p["band"],
                         "same_book": p["same_book"], "cos": p["cos"],
                         "a": a["item_id"], "b": b["item_id"], "a_title": a["title"], "b_title": b["title"]})

    if verdict == "unrelated":
        continue

    if verdict == "same_concept" and p["same_book"]:
        same_chapter = a.get("chapter_id") == b.get("chapter_id")
        safe = bool(v.get("merge_safe"))
        high = conf == "high"
        mergeable = safe and same_chapter and high
        # canonical: passed first, then more evidence, then longer body
        def score(c):
            return (c.get("review_status") == "passed",
                    len(evidence.get(c["item_id"], [])),
                    len(c.get("body_preview") or ""),
                    )
        sa, sb = score(a), score(b)
        keep, lose = (a, b) if sa >= sb else (b, a)
        record = {"pair_id": pid, "keep": keep["item_id"], "lose": lose["item_id"],
                  "keep_title": keep["title"], "lose_title": lose["title"],
                  "book_id": a["book_id"], "chapter_a": a.get("chapter_id"), "chapter_b": b.get("chapter_id"),
                  "same_chapter": same_chapter,
                  "merge_safe": safe, "confidence": conf,
                  "rationale": why}
        if mergeable:
            merges.append({**record, "action": "merge"})
        else:
            reason = []
            if not same_chapter:
                reason.append("两卡分属不同章节")
            if not safe:
                reason.append("模型判定非同一处文本（merge_safe=false）")
            if not high:
                reason.append(f"置信度为 {conf}")
            review.append({**record, "action": "review",
                           "why": "同书同指但仍需人工确认合并：" + "；".join(reason)})
        continue

    # relation edges
    if verdict == "same_concept":
        rtype = "same_as"
        x, y = sorted([a["item_id"], b["item_id"]])
        note = f"同指（identity）：{why} 两卡各自保留所属书的语境与出处，未合并。"
    elif verdict == "distinct_sense":
        rtype = "distinction"
        x, y = sorted([a["item_id"], b["item_id"]])
        note = f"同词异指：{why}"
    elif verdict == "related":
        rtype = relation if relation in REL else "compares_with"
        if nfrom == "B":
            x, y = b["item_id"], a["item_id"]
        else:
            x, y = a["item_id"], b["item_id"]
        note = f"关联（{rtype}）：{why}"
    else:
        problems.append({"pair_id": pid, "why": f"unexpected verdict {verdict}"})
        continue

    ev = []
    for side, iid in (("from", x), ("to", y)):
        for e in evidence.get(iid, [])[:2]:
            ev.append({"side": side, "item_id": iid, **e})
    if not ev:
        problems.append({"pair_id": pid, "why": "no source evidence on either card"})
        continue
    relations.append({"pair_id": pid, "from": x, "to": y, "type": rtype, "note": note,
                      "evidence": ev, "confidence": conf,
                      "from_title": items[x]["title"], "to_title": items[y]["title"],
                      "band": p["band"], "cos": p["cos"]})

# merged cards must not leave dangling relation endpoints: redirect lose -> keep
remap = {m["lose"]: m["keep"] for m in merges}
redirected = 0
for rel in relations:
    for field in ("from", "to"):
        if rel[field] in remap:
            rel[field] = remap[rel[field]]
            redirected += 1
relations = [r for r in relations if r["from"] != r["to"]]
for rel in relations:
    rel["from_title"] = items.get(rel["from"], {}).get("title") or rel["from_title"]
    rel["to_title"] = items.get(rel["to"], {}).get("title") or rel["to_title"]

# de-duplicate relation edges (same from/to/type) keeping the highest confidence
rank = {"high": 3, "medium": 2, "low": 1}
best = {}
for rel in relations:
    key = (rel["from"], rel["to"], rel["type"])
    if key not in best or rank[rel["confidence"]] > rank[best[key]["confidence"]]:
        best[key] = rel
dedup = list(best.values())
dropped = len(relations) - len(dedup)


def dump(name, rows):
    with open(os.path.join(out_dir, name), "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


dump("adjudication.jsonl", adjudication)
dump("relations-plan.jsonl", dedup)
dump("merges-plan.jsonl", merges)
dump("review-plan.jsonl", review)

by_type = Counter(r["type"] for r in dedup)
summary = {
    "pairs_total": len(pairs),
    "adjudicated": len(adjudication),
    "adjudicated_by_method": dict(Counter(r["method"] for r in adjudication)),
    "verdicts": dict(Counter(r["verdict"] for r in adjudication)),
    "relations_planned": len(dedup),
    "relations_by_type": dict(by_type),
    "relations_by_confidence": dict(Counter(r["confidence"] for r in dedup)),
    "relations_without_evidence": sum(1 for r in dedup if not r["evidence"]),
    "duplicate_edges_dropped": dropped,
    "relation_endpoints_redirected_by_merge": redirected,
    "merges": len(merges),
    "review_flags": len(review),
    "problems": problems[:20],
    "problem_count": len(problems),
    "rule_sample": {"checked": len(rule_sample),
                    "agrees_with_rule": sum(1 for v in rule_sample.values() if v["verdict"] == "unrelated"),
                    "disagrees": {pid: v["verdict"] for pid, v in rule_sample.items() if v["verdict"] != "unrelated"}},
}
with open(os.path.join(out_dir, "summary.json"), "w", encoding="utf-8") as fh:
    json.dump(summary, fh, ensure_ascii=False, indent=2)
print(json.dumps(summary, ensure_ascii=False, indent=2))
