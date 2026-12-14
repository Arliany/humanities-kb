#!/usr/bin/env python
"""P3 pass merge: reconcile pass-1 adjudication with the pass-2 re-adjudication.

Rules (documented in the consolidation report):
  pass1 related-family + pass2 same_concept  -> same_as (confidence medium; note records both passes)
  pass1 related-family + pass2 related       -> pass1 type
  pass1 related-family + pass2 distinct_sense-> pass1 type, confidence low, note records conflict
  pass1 related-family + pass2 unrelated     -> drop edge, review flag
  pass1 distinction   + pass2 distinct_sense -> distinction
  pass1 distinction   + pass2 related        -> distinction, confidence low, note records conflict
  pass1 distinction   + pass2 same_concept   -> drop edge, review flag (contested identity)
  pass1 distinction   + pass2 unrelated      -> drop edge, review flag
  pass1 same_as (no pass-2 row)              -> keep as is (blind recheck: 24/24 agreed)
"""
import json
import os
import sys
from collections import Counter

p3 = sys.argv[1]
out = sys.argv[2]
os.makedirs(out, exist_ok=True)

plan = [json.loads(l) for l in open(os.path.join(p3, "relations-plan.jsonl"), encoding="utf-8")]
adj = {json.loads(l)["pair_id"]: json.loads(l) for l in open(os.path.join(p3, "adjudication.jsonl"), encoding="utf-8")}

pass2 = {}
vdir = os.path.join(p3, "pass2", "verdicts")
for name in os.listdir(vdir):
    if not name.endswith(".json"):
        continue
    d = json.load(open(os.path.join(vdir, name), encoding="utf-8"))
    for v in d["verdicts"]:
        pass2[v["pair_id"]] = v

RELATED = {"compares_with", "component_of", "supports"}
final, conflicts, dropped = [], [], []
counts = Counter()
for rel in plan:
    pid, t = rel["pair_id"], rel["type"]
    v2 = pass2.get(pid)
    if t == "same_as" or v2 is None:
        final.append(rel)
        counts["kept_pass1"] += 1
        continue
    verdict2 = v2["verdict"]
    note2 = v2.get("rationale", "")
    conf = rel["confidence"]

    if t in RELATED:
        if verdict2 == "same_concept":
            rel = {**rel, "type": "same_as", "confidence": "medium",
                   "note": f"同指（两轮裁决：第一轮判关联，第二轮判同指）：{rel['note'].split('：', 1)[-1]} 两卡各自保留所属书的语境与出处，未合并。",
                   "pass2": verdict2}
            final.append(rel)
            counts["flipped_to_same_as"] += 1
        elif verdict2 == "related":
            final.append(rel)
            counts["kept_related"] += 1
        elif verdict2 == "distinct_sense":
            rel = {**rel, "confidence": "low",
                   "note": f"{rel['note']}（第二轮裁决判为同词异指：{note2[:40]}）", "pass2": verdict2}
            final.append(rel)
            counts["related_type_conflict"] += 1
            conflicts.append({"pair_id": pid, "kind": "related_vs_distinct", "pass1": t, "pass2": verdict2})
        else:  # unrelated
            dropped.append({**rel, "why": f"第二轮判 unrelated：{note2[:50]}"})
            counts["dropped_unrelated"] += 1
    elif t == "distinction":
        if verdict2 == "distinct_sense":
            final.append(rel)
            counts["kept_distinction"] += 1
        elif verdict2 == "related":
            rel = {**rel, "confidence": "low",
                   "note": f"{rel['note']}（第二轮判为关联而非异指：{note2[:40]}）", "pass2": verdict2}
            final.append(rel)
            counts["distinction_low"] += 1
            conflicts.append({"pair_id": pid, "kind": "distinction_vs_related", "pass1": t, "pass2": verdict2})
        else:  # same_concept / unrelated
            dropped.append({**rel, "why": f"两轮相反：第一轮判同词异指，第二轮判{verdict2}（{note2[:40]}）"})
            counts["dropped_contested"] += 1
            conflicts.append({"pair_id": pid, "kind": "distinction_vs_identity", "pass1": t, "pass2": verdict2})
    else:
        final.append(rel)

# dedupe again after any type flip (a flip can collide with an existing same_as edge)
rank = {"high": 3, "medium": 2, "low": 1}
best = {}
for rel in final:
    key = (rel["from"], rel["to"], rel["type"])
    if key not in best or rank[rel["confidence"]] > rank[best[key]["confidence"]]:
        best[key] = rel
final = list(best.values())


def dump(name, rows):
    with open(os.path.join(out, name), "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


dump("relations-final.jsonl", final)
dump("dropped.jsonl", dropped)
dump("conflicts.jsonl", conflicts)
summary = {
    "pass2_rows": len(pass2),
    "relations_in": len(plan),
    "relations_final": len(final),
    "by_type": dict(Counter(r["type"] for r in final)),
    "by_confidence": dict(Counter(r["confidence"] for r in final)),
    "decisions": dict(counts),
    "dropped": len(dropped),
    "conflicts": len(conflicts),
    "without_evidence": sum(1 for r in final if not r["evidence"]),
}
json.dump(summary, open(os.path.join(out, "summary.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print(json.dumps(summary, ensure_ascii=False, indent=2))
