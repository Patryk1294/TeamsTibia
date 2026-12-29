import json, os, sys, time, requests
from datetime import datetime, timezone
from pathlib import Path

API = "https://api.tibiadata.com/v5"        # highscores
CHAR_API = "https://api.tibiadata.com/v5"   # dane pojedynczych postaci
S = requests.Session()
S.headers["User-Agent"] = "TeamsTibia-bot (https://github.com/Patryk1294/TeamsTibia)"
PAGES = 10   # ile stron highscores pobierać na każdym świecie (1 strona = 50 graczy)
MIN_GAP_MIN = 20   # nie zapisuj kolejnego snapshotu, jeśli poprzedni jest świeższy (ochrona przed dublami z kilku harmonogramów)
FORCE = os.environ.get("FORCE", "").lower() == "true"   # ręczne uruchomienie z zaznaczonym "force' pomija ochronę

cfg = json.loads(Path("config.json").read_text(encoding="utf-8"))
hist_path = Path("data/history.json")
hist_path.parent.mkdir(exist_ok=True)
history = json.loads(hist_path.read_text(encoding="utf-8")) if hist_path.exists() else {}

# ochrona przed zdublowanym snapshotem (np. gdy zadanie uruchomią naraz harmonogram Cloudflare i GitHuba)
stamps = [k for k in history if "T" in k]
if stamps and not FORCE:
    last = datetime.strptime(max(stamps), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    age_min = (datetime.now(timezone.utc) - last).total_seconds() / 60
    if age_min < MIN_GAP_MIN:
        print(f"skip: ostatni snapshot ma {age_min:.0f} min (< {MIN_GAP_MIN} min)")
        sys.exit(0)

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
    failed_in_row = 0
    for page in range(1, PAGES + 1):
        ok = False
        for attempt in range(3):   # strona highscores bywa chwilowo niedostępna: 3 próby
            try:
                r = S.get(f"{API}/highscores/{world}/experience/all/{page}", timeout=30).json()
                for e in r["highscores"]["highscore_list"]:
                    hs[world][e["name"]] = (e["level"], e["value"], e.get("vocation"))
                ok = True
                break
            except Exception as ex:
                print(world, "highscores page", page, "attempt", attempt + 1, "error:", str(ex)[:120])
                time.sleep(attempt + 1)
        failed_in_row = 0 if ok else failed_in_row + 1
        if failed_in_row >= (1 if page == 1 else 2):   # świat nie odpowiada: nie tracimy czasu na kolejne strony
            break
        time.sleep(0.5)

# Gdy highscores jakiegoś świata w ogóle nie działają, nie zapisujemy snapshotu: wszyscy gracze
# dostaliby wtedy exp przybliżony z levelu, co zepsułoby wyliczone przyrosty. Następny przebieg to naprawi.
empty = [w for w, d in hs.items() if not d]
if empty:
    print("ERROR: brak danych highscores dla świata:", ", ".join(empty), "- snapshot pominięty")
    sys.exit(1)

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
