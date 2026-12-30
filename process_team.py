"""Przetwarza zgłoszenie drużyny z GitHub Issue i dopisuje ją do config.json.
Treść zgłoszenia jest traktowana jako NIEZAUFANE dane: jest tylko parsowana i walidowana."""
import json, os, re, subprocess, sys, time
from pathlib import Path
import requests

API = "https://api.tibiadata.com/v4"        # highscores
CHAR_API = "https://api.tibiadata.com/v5"   # dane pojedynczych postaci
MIN_TEAM_SIZE, MAX_TEAM_SIZE = 3, 4   # drużyny 3- lub 4-osobowe
MAX_TOTAL_PLAYERS = 100
WORLD_RE = re.compile(r"^[A-Za-z]{3,20}$")


def players_of(v):
    return v if isinstance(v, list) else v.get("players", [])


def world_of(v, cfg):
    return cfg.get("world") if isinstance(v, list) else (v.get("world") or cfg.get("world"))
LETTERS = "A-Za-zÀ-ÖØ-öø-ÿ"
NICK_RE = re.compile(rf"^[{LETTERS}][{LETTERS}' -]{{1,28}}$")
TEAM_RE = re.compile(r"^\w[\w '’.-]{2,29}$")


def norm(s):
    return " ".join(str(s).split())


def gh(*args):
    subprocess.run(["gh", *args], check=True)


def finish(num, text, ok):
    gh("issue", "comment", num, "--body", text)
    if ok:
        gh("issue", "close", num)
    else:
        gh("issue", "close", num, "--reason", "not planned")


HEADERS = {"User-Agent": "TeamsTibia-bot (https://github.com/Patryk1294/TeamsTibia)"}


def check_character(name):
    """Zwraca (nazwa_kanoniczna, świat, None) albo (None, None, powód)."""
    last = "brak odpowiedzi"
    for attempt in range(4):
        try:
            r = requests.get(f"{CHAR_API}/character/{requests.utils.quote(name)}", headers=HEADERS, timeout=30)
            if r.status_code == 200:
                j = r.json()["character"]
                c = j["character"] if "character" in j else j
                break
            last = f"HTTP {r.status_code}"
            print(name, last, r.text[:300])
        except Exception as ex:
            last = type(ex).__name__
            print(name, "error:", repr(ex))
        time.sleep(3 * (attempt + 1))
    else:
        return None, None, f"{name}: nie udało się sprawdzić postaci ({last}); spróbuj ponownie później"
    real = c.get("name") or ""
    if not real:
        return None, None, f"{name}: nie znaleziono takiej postaci w Tibii"
    return real, (c.get("world") or ""), None


_hs_cache = {}


def lookup_highscores(name, world):
    """Awaryjnie: szuka postaci w top 1000 highscores świata. Zwraca (nazwa, świat) albo None."""
    key = world.lower()
    if key not in _hs_cache:
        found = {}
        for page in range(1, 21):
            try:
                r = requests.get(f"{API}/highscores/{requests.utils.quote(world)}/experience/all/{page}", headers=HEADERS, timeout=30)
                if r.status_code != 200:
                    print("highscores", world, page, "HTTP", r.status_code)
                    break
                for e in r.json()["highscores"]["highscore_list"]:
                    found[e["name"].lower()] = e["name"]
            except Exception as ex:
                print("highscores", world, page, "error:", repr(ex))
                break
            time.sleep(0.5)
        _hs_cache[key] = found
    real = _hs_cache[key].get(name.lower())
    return (real, world.capitalize()) if real else None


TRUSTED = os.environ.get("TRUSTED") == "1"   # zgłoszenie zatwierdzone ręcznie przez administratora (etykieta approved)


def main():
    body = os.environ["ISSUE_BODY"] or ""
    num = os.environ["ISSUE_NUMBER"]
    cfg = json.loads(Path("config.json").read_text(encoding="utf-8"))
    errors = []

    m = re.search(r"```json\s*(\{.*?\})\s*```", body, re.S)
    try:
        req = json.loads(m.group(1))
        team = norm(req["team"])
        world_req = norm(req.get("world", ""))
        players = [norm(p) for p in req["players"]]
        assert isinstance(req["players"], list)
    except Exception:
        finish(num, "Nie udało się odczytać zgłoszenia. Użyj formularza na stronie i nie zmieniaj treści zgłoszenia.", False)
        return

    if not WORLD_RE.match(world_req):
        errors.append("Niepoprawna nazwa serwera (same litery, np. Antica).")

    if not TEAM_RE.match(team):
        errors.append("Nazwa drużyny: 3–30 znaków (litery, cyfry, spacje, - ' .).")
    elif team.lower() in {g.lower() for g in cfg["groups"]}:
        errors.append(f"Drużyna „{team}” już istnieje.")

    if not (MIN_TEAM_SIZE <= len(players) <= MAX_TEAM_SIZE):
        errors.append(f"Drużyna musi mieć {MIN_TEAM_SIZE} lub {MAX_TEAM_SIZE} graczy (w zgłoszeniu: {len(players)}).")

    existing = {n.lower() for v in cfg["groups"].values() for n in players_of(v)}
    if len(existing) + len(players) > MAX_TOTAL_PLAYERS:
        errors.append("Osiągnięto limit graczy w bazie. Skontaktuj się z administratorem.")

    seen = set()
    for p in players:
        k = p.lower()
        if not NICK_RE.match(p):
            errors.append(f"{p}: niepoprawny nick.")
        elif k in seen:
            errors.append(f"{p}: powtórzony w zgłoszeniu.")
        elif k in existing:
            errors.append(f"{p}: jest już w bazie.")
        seen.add(k)

    final = []
    team_world = None
    if not errors and TRUSTED:
        # administrator sprawdził postacie ręcznie na tibia.com: pomijamy zapytania do API
        final = list(players)
        team_world = world_req.capitalize()
    elif not errors:
        for p in players:
            real, cworld, why = check_character(p)
            if why and "HTTP 5" in why:
                hit = lookup_highscores(p, world_req)
                if hit:
                    real, cworld, why = hit[0], hit[1], None
                else:
                    why = f"{p}: API Tibii jest chwilowo niedostępne ({why.split('(')[-1].split(')')[0]}), a postaci nie ma w top 1000 serwera {world_req}. Spróbuj ponownie później."
            if why:
                errors.append(why)
            elif cworld.lower() != world_req.lower():
                errors.append(f"{real}: gra na serwerze {cworld}, a drużyna ma być z serwera {world_req}.")
            elif real.lower() in existing or real.lower() in {f.lower() for f in final}:
                errors.append(f"{real}: jest już w bazie.")
            else:
                final.append(real)
                team_world = cworld
            time.sleep(0.5)

    if errors:
        finish(num, "Zgłoszenie odrzucone:\n\n" + "\n".join(f"- {e}" for e in errors), False)
        return

    entry = {"world": team_world, "players": final}
    leader = req.get("leader") if isinstance(req.get("leader"), str) else ""
    lead = next((n for n in final if leader and n.lower() == norm(leader).lower()), "")   # lider = postać, w której komentarzu był kod
    if lead:
        entry["leader"] = lead
    cfg["groups"][team] = entry
    Path("config.json").write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    subprocess.run(["git", "config", "user.name", "bot"], check=True)
    subprocess.run(["git", "config", "user.email", "bot@users.noreply.github.com"], check=True)
    subprocess.run(["git", "add", "config.json"], check=True)
    subprocess.run(["git", "commit", "-m", f"add team (issue #{num})"], check=True)
    subprocess.run(["git", "pull", "--rebase"], check=True)
    subprocess.run(["git", "push"], check=True)
    finish(num, f"Dodano drużynę „{team}” ({len(final)} graczy, serwer {team_world}). Dane pojawią się na stronie po następnym snapshocie (właśnie go uruchamiam).", True)
    subprocess.run(["gh", "workflow", "run", "collect.yml"])  # odświeżenie danych; brak błędu, jeśli się nie uda


if __name__ == "__main__":
    main()"""Przetwarza zgłoszenie drużyny z GitHub Issue i dopisuje ją do config.json.
Treść zgłoszenia jest traktowana jako NIEZAUFANE dane: jest tylko parsowana i walidowana."""
import json, os, re, subprocess, sys, time
from pathlib import Path
import requests

API = "https://api.tibiadata.com/v4"        # highscores
CHAR_API = "https://api.tibiadata.com/v5"   # dane pojedynczych postaci
MIN_TEAM_SIZE, MAX_TEAM_SIZE = 3, 4   # drużyny 3- lub 4-osobowe
MAX_TOTAL_PLAYERS = 100
WORLD_RE = re.compile(r"^[A-Za-z]{3,20}$")


def players_of(v):
    return v if isinstance(v, list) else v.get("players", [])


def world_of(v, cfg):
    return cfg.get("world") if isinstance(v, list) else (v.get("world") or cfg.get("world"))
LETTERS = "A-Za-zÀ-ÖØ-öø-ÿ"
NICK_RE = re.compile(rf"^[{LETTERS}][{LETTERS}' -]{{1,28}}$")
TEAM_RE = re.compile(r"^\w[\w '’.-]{2,29}$")


def norm(s):
    return " ".join(str(s).split())


def gh(*args):
    subprocess.run(["gh", *args], check=True)


def finish(num, text, ok):
    gh("issue", "comment", num, "--body", text)
    if ok:
        gh("issue", "close", num)
    else:
        gh("issue", "close", num, "--reason", "not planned")


HEADERS = {"User-Agent": "TeamsTibia-bot (https://github.com/Patryk1294/TeamsTibia)"}


def check_character(name):
    """Zwraca (nazwa_kanoniczna, świat, None) albo (None, None, powód)."""
    last = "brak odpowiedzi"
    for attempt in range(4):
        try:
            r = requests.get(f"{CHAR_API}/character/{requests.utils.quote(name)}", headers=HEADERS, timeout=30)
            if r.status_code == 200:
                j = r.json()["character"]
                c = j["character"] if "character" in j else j
                break
            last = f"HTTP {r.status_code}"
            print(name, last, r.text[:300])
        except Exception as ex:
            last = type(ex).__name__
            print(name, "error:", repr(ex))
        time.sleep(3 * (attempt + 1))
    else:
        return None, None, f"{name}: nie udało się sprawdzić postaci ({last}); spróbuj ponownie później"
    real = c.get("name") or ""
    if not real:
        return None, None, f"{name}: nie znaleziono takiej postaci w Tibii"
    return real, (c.get("world") or ""), None


_hs_cache = {}


def lookup_highscores(name, world):
    """Awaryjnie: szuka postaci w top 1000 highscores świata. Zwraca (nazwa, świat) albo None."""
    key = world.lower()
    if key not in _hs_cache:
        found = {}
        for page in range(1, 21):
            try:
                r = requests.get(f"{API}/highscores/{requests.utils.quote(world)}/experience/all/{page}", headers=HEADERS, timeout=30)
                if r.status_code != 200:
                    print("highscores", world, page, "HTTP", r.status_code)
                    break
                for e in r.json()["highscores"]["highscore_list"]:
                    found[e["name"].lower()] = e["name"]
            except Exception as ex:
                print("highscores", world, page, "error:", repr(ex))
                break
            time.sleep(0.5)
        _hs_cache[key] = found
    real = _hs_cache[key].get(name.lower())
    return (real, world.capitalize()) if real else None


TRUSTED = os.environ.get("TRUSTED") == "1"   # zgłoszenie zatwierdzone ręcznie przez administratora (etykieta approved)


def main():
    body = os.environ["ISSUE_BODY"] or ""
    num = os.environ["ISSUE_NUMBER"]
    cfg = json.loads(Path("config.json").read_text(encoding="utf-8"))
    errors = []

    m = re.search(r"```json\s*(\{.*?\})\s*```", body, re.S)
    try:
        req = json.loads(m.group(1))
        team = norm(req["team"])
        world_req = norm(req.get("world", ""))
        players = [norm(p) for p in req["players"]]
        assert isinstance(req["players"], list)
    except Exception:
        finish(num, "Nie udało się odczytać zgłoszenia. Użyj formularza na stronie i nie zmieniaj treści zgłoszenia.", False)
        return

    if not WORLD_RE.match(world_req):
        errors.append("Niepoprawna nazwa serwera (same litery, np. Antica).")

    if not TEAM_RE.match(team):
        errors.append("Nazwa drużyny: 3–30 znaków (litery, cyfry, spacje, - ' .).")
    elif team.lower() in {g.lower() for g in cfg["groups"]}:
        errors.append(f"Drużyna „{team}” już istnieje.")

    if not (MIN_TEAM_SIZE <= len(players) <= MAX_TEAM_SIZE):
        errors.append(f"Drużyna musi mieć {MIN_TEAM_SIZE} lub {MAX_TEAM_SIZE} graczy (w zgłoszeniu: {len(players)}).")

    existing = {n.lower() for v in cfg["groups"].values() for n in players_of(v)}
    if len(existing) + len(players) > MAX_TOTAL_PLAYERS:
        errors.append("Osiągnięto limit graczy w bazie. Skontaktuj się z administratorem.")

    seen = set()
    for p in players:
        k = p.lower()
        if not NICK_RE.match(p):
            errors.append(f"{p}: niepoprawny nick.")
        elif k in seen:
            errors.append(f"{p}: powtórzony w zgłoszeniu.")
        elif k in existing:
            errors.append(f"{p}: jest już w bazie.")
        seen.add(k)

    final = []
    team_world = None
    if not errors and TRUSTED:
        # administrator sprawdził postacie ręcznie na tibia.com: pomijamy zapytania do API
        final = list(players)
        team_world = world_req.capitalize()
    elif not errors:
        for p in players:
            real, cworld, why = check_character(p)
            if why and "HTTP 5" in why:
                hit = lookup_highscores(p, world_req)
                if hit:
                    real, cworld, why = hit[0], hit[1], None
                else:
                    why = f"{p}: API Tibii jest chwilowo niedostępne ({why.split('(')[-1].split(')')[0]}), a postaci nie ma w top 1000 serwera {world_req}. Spróbuj ponownie później."
            if why:
                errors.append(why)
            elif cworld.lower() != world_req.lower():
                errors.append(f"{real}: gra na serwerze {cworld}, a drużyna ma być z serwera {world_req}.")
            elif real.lower() in existing or real.lower() in {f.lower() for f in final}:
                errors.append(f"{real}: jest już w bazie.")
            else:
                final.append(real)
                team_world = cworld
            time.sleep(0.5)

    if errors:
        finish(num, "Zgłoszenie odrzucone:\n\n" + "\n".join(f"- {e}" for e in errors), False)
        return

    entry = {"world": team_world, "players": final}
    leader = req.get("leader") if isinstance(req.get("leader"), str) else ""
    lead = next((n for n in final if leader and n.lower() == norm(leader).lower()), "")   # lider = postać, w której komentarzu był kod
    if lead:
        entry["leader"] = lead
    cfg["groups"][team] = entry
    Path("config.json").write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    subprocess.run(["git", "config", "user.name", "bot"], check=True)
    subprocess.run(["git", "config", "user.email", "bot@users.noreply.github.com"], check=True)
    subprocess.run(["git", "add", "config.json"], check=True)
    subprocess.run(["git", "commit", "-m", f"add team (issue #{num})"], check=True)
    subprocess.run(["git", "pull", "--rebase"], check=True)
    subprocess.run(["git", "push"], check=True)
    finish(num, f"Dodano drużynę „{team}” ({len(final)} graczy, serwer {team_world}). Dane pojawią się na stronie po następnym snapshocie (właśnie go uruchamiam).", True)
    subprocess.run(["gh", "workflow", "run", "collect.yml"])  # odświeżenie danych; brak błędu, jeśli się nie uda


if __name__ == "__main__":
    main()
