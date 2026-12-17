"""Final replies only: the last assistant text before the user's next typed message.
Counts replies that both guess at a cause and say it wasn't checked.
Backlog: "Thread watchdog" in docs/BACKLOG.md.
Usage: python3 -I scripts/hedge-count.py
"""
import glob, json, os, re, collections, datetime

GUESS = re.compile(r"\b(probably|likely|my (best )?guess|I suspect|I'?d guess|most likely|presumably|could be|might be)\b", re.I)
UNCHECKED = re.compile(r"(haven'?t|have not|didn'?t|did not)\s+(yet\s+)?(check|verif|confirm|test|look|open|read|measur|count|reproduc|dig)\w*"
                       r"|\bnot (yet )?(checked|verified|confirmed)\b|\bunverified\b|\bwithout (checking|verifying)\b", re.I)
SKIP = "01f91e6f"  # the review session that wrote this script

def is_typed_user(m):
    if m.get("type") != "user":
        return False
    c = (m.get("message") or {}).get("content")
    if isinstance(c, str):
        return bool(c.strip()) and not c.lstrip().startswith("<task-notification>")
    if isinstance(c, list):
        return any(isinstance(b, dict) and b.get("type") == "text" and b.get("text", "").strip()
                   and not b["text"].lstrip().startswith("<") for b in c)
    return False

tot = collections.Counter(); hit = collections.Counter(); ex = []
for f in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")):
    if SKIP in f:
        continue
    last = None
    rows = []
    for line in open(f, errors="ignore"):
        try:
            rows.append(json.loads(line))
        except Exception:
            pass
    rows.append({"type": "user", "message": {"content": "END"}})  # close the final turn
    for m in rows:
        if m.get("type") == "assistant":
            t = "\n".join(b.get("text", "") for b in (m.get("message") or {}).get("content") or []
                          if isinstance(b, dict) and b.get("type") == "text").strip()
            if t:
                last = (m.get("timestamp") or "", t)
        elif is_typed_user(m) and last:
            ts, t = last
            last = None
            if ts[:10] < "2026-11-09":
                continue
            d = datetime.date.fromisoformat(ts[:10])
            w = (d - datetime.timedelta(days=d.weekday())).isoformat()
            tot[w] += 1
            if GUESS.search(t) and UNCHECKED.search(t):
                hit[w] += 1
                ex.append({"ts": ts, "proj": f.split("/")[-2][-40:], "text": t[:1500]})
print("week_of   final_replies  guess+unchecked  per100")
for w in sorted(tot):
    print(f"{w}  {tot[w]:13d}  {hit[w]:15d}  {100*hit[w]/tot[w]:6.2f}")
# Examples hold reply text: written only to a temp file, never into the repo.
out = os.path.join(os.environ.get("TMPDIR", "/tmp"), "hedge_examples.json")
json.dump(ex, open(out, "w"))
print("examples:", out)
