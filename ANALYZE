import json
from collections import defaultdict
from datetime import datetime
from zoneinfo import ZoneInfo
from pathlib import Path

PL = ZoneInfo("Europe/Warsaw")
cfg = json.loads(Path("config.json").read_text(encoding="utf-8"))
hist = json.loads(Path("data/history.json").read_text(encoding="utf-8"))

# ostatni snapshot każdego dnia (czas polski) dla każdego gracza
last = defaultdict(dict)   # last[gracz][data] = (exp, exact)
for stamp in sorted(hist):
    if "T" not in stamp:                      # stare wpisy bez godziny
        day = stamp
    else:
        dt = datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=ZoneInfo("UTC"))
        day = dt.astimezone(PL).date().isoformat()
    for name, d in hist[stamp].items():
        last[name][day] = (d["exp"], d["exact"])

# dzienny przyrost = koniec dnia - koniec poprzedniego dnia
daily = defaultdict(dict)  # daily[gracz][data] = (przyrost, exact)
for name, days in last.items():
    ds = sorted(days)
    for prev, cur in zip(ds, ds[1:]):
        gain = days[cur][0] - days[prev][0]
        daily[name][cur] = (gain, days[cur][1] and days[prev][1])

print("=== GRACZE ===")
for name in sorted(daily):
    for day, (gain, exact) in sorted(daily[name].items()):
        print(f"{day}  {name:20} {gain:+,}" + ("" if exact else "  (przybliżone)"))

print("\n=== GRUPY ===")
for g, members in cfg["groups"].items():
    totals = defaultdict(int)
    for m in members:
        for day, (gain, _) in daily.get(m, {}).items():
            totals[day] += gain
    for day in sorted(totals):
        print(f"{day}  {g:15} {totals[day]:+,}")
