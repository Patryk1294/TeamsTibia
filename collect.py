import json, time, requests
from datetime import datetime, timezone
from pathlib import Path

API = "https://api.tibiadata.com/v5"        # highscores
CHAR_API = "https://api.tibiadata.com/v5"   # dane pojedynczych postaci
S = requests.Session()
S.headers["User-Agent"] = "TeamsTibia-bot (https://github.com/Patryk1294/TeamsTibia)"
PAGES = 10   # ile stron highscores pobierać na każdym świecie (1 strona = 50 graczy)

cfg = json.loads(Path("config.json").read_text(encoding="utf-8"))
hist_path = Path("data/history.json")
hist_path.parent.mkdir(exist_ok=True)
history = json.loads(hist_path.read_text(encoding="utf-8")) if hist_path.exists() else {}

def exp_for_level(l):
    return int(50/3 * (l**3 - 6*l**2 + 17*l - 12))

# gracz -> świat. Stary format grupy: lista (świat domyślny z cfg["world"]),
# nowy format: {"world": "...", "players": [...]}
player_world = {}
for g, v in cfg["groups"].items():
    if isinstance(v, list):
        world, plist = cfg.get("world"), v
    else:
        world, plist = v.get("world") or cfg.get("world"), v.get("players", [])
    for p in plist:
        player_world[p] = world

# highscores każdego używanego świata: świat -> {nick: (level, exp, profesja)}
hs = {}
for world in sorted({w for w in player_world.values() if w}):
    hs[world] = {}
    for page in range(1, PAGES + 1):
        try:
            r = S.get(f"{API}/highscores/{world}/experience/all/{page}", timeout=30).json()
            for e in r["highscores"]["highscore_list"]:
                hs[world][e["name"]] = (e["level"], e["value"], e.get("vocation"))
        except Exception as ex:
            print(world, "highscores page", page, "error:", ex)
        time.sleep(0.5)

today = {}
for name in sorted(player_world):
    world = player_world[name]
    if world and name in hs.get(world, {}):
        level, exp, vocation = hs[world][name]
        exact = True
    else:
        try:
            r = S.get(f"{CHAR_API}/character/{name}", timeout=30).json()
            c = r["character"]["character"] if "character" in r["character"] else r["character"]
            level, vocation = c["level"], c.get("vocation")
            exp, exact = exp_for_level(level), False
        except Exception as ex:
            print(name, "error:", ex)
            continue
        time.sleep(0.5)
    today[name] = {"level": level, "exp": exp, "exact": exact, "vocation": vocation, "world": world}

stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
history[stamp] = today
hist_path.write_text(json.dumps(history, ensure_ascii=False, indent=1), encoding="utf-8")
print("saved", len(today), "players at", stamp)
