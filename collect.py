import json, time, requests
from datetime import datetime, timezone
from pathlib import Path

API = "https://api.tibiadata.com/v4"
PAGES = 10   # ile stron highscores pobierać (1 strona = 50 graczy)

cfg = json.loads(Path("config.json").read_text(encoding="utf-8"))
hist_path = Path("data/history.json")
hist_path.parent.mkdir(exist_ok=True)
history = json.loads(hist_path.read_text(encoding="utf-8")) if hist_path.exists() else {}

def exp_for_level(l):
    return int(50/3 * (l**3 - 6*l**2 + 17*l - 12))

# highscores świata (dokładny exp dla topki): nick -> (level, exp, profesja)
hs = {}
for page in range(1, PAGES + 1):
    try:
        r = requests.get(f"{API}/highscores/{cfg['world']}/experience/all/{page}", timeout=30).json()
        for e in r["highscores"]["highscore_list"]:
            hs[e["name"]] = (e["level"], e["value"], e.get("vocation"))
    except Exception as ex:
        print("highscores page", page, "error:", ex)
    time.sleep(0.5)

players = sorted({p for g in cfg["groups"].values() for p in g})
today = {}
for name in players:
    if name in hs:
        level, exp, vocation = hs[name]
        exact = True
    else:
        try:
            r = requests.get(f"{API}/character/{name}", timeout=30).json()
            c = r["character"]["character"]
            level, vocation = c["level"], c.get("vocation")
            exp, exact = exp_for_level(level), False
        except Exception as ex:
            print(name, "error:", ex)
            continue
        time.sleep(0.5)
    today[name] = {"level": level, "exp": exp, "exact": exact, "vocation": vocation}

stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
history[stamp] = today
hist_path.write_text(json.dumps(history, ensure_ascii=False, indent=1), encoding="utf-8")
print("saved", len(today), "players at", stamp)
