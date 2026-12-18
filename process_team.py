"""Przetwarza zgłoszenie drużyny z GitHub Issue i dopisuje ją do config.json.
Treść zgłoszenia jest traktowana jako NIEZAUFANE dane: jest tylko parsowana i walidowana."""
import json, os, re, subprocess, sys, time
from pathlib import Path
import requests

API = "https://api.tibiadata.com/v4"
MAX_PLAYERS_PER_TEAM = 10
MAX_TOTAL_PLAYERS = 100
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


def check_character(name, world):
    """Zwraca (nazwa_kanoniczna, None) albo (None, powód)."""
    try:
        r = requests.get(f"{API}/character/{requests.utils.quote(name)}", timeout=30)
        r.raise_for_status()
        c = r.json()["character"]["character"]
    except Exception:
        return None, f"{name}: nie udało się sprawdzić postaci (spróbuj ponownie później)"
    real = c.get("name") or ""
    if not real:
        return None, f"{name}: nie znaleziono takiej postaci w Tibii"
    if (c.get("world") or "").lower() != world.lower():
        return None, f"{real}: postać gra na świecie {c.get('world')}, a potrzebny jest {world}"
    return real, None


def main():
    body = os.environ["ISSUE_BODY"] or ""
    num = os.environ["ISSUE_NUMBER"]
    cfg = json.loads(Path("config.json").read_text(encoding="utf-8"))
    errors = []

    m = re.search(r"```json\s*(\{.*?\})\s*```", body, re.S)
    try:
        req = json.loads(m.group(1))
        team = norm(req["team"])
        players = [norm(p) for p in req["players"]]
        assert isinstance(req["players"], list)
    except Exception:
        finish(num, "Nie udało się odczytać zgłoszenia. Użyj formularza na stronie i nie zmieniaj treści zgłoszenia.", False)
        return

    if not TEAM_RE.match(team):
        errors.append("Nazwa drużyny: 3–30 znaków (litery, cyfry, spacje, - ' .).")
    elif team.lower() in {g.lower() for g in cfg["groups"]}:
        errors.append(f"Drużyna „{team}” już istnieje.")

    if not players:
        errors.append("Brak graczy na liście.")
    if len(players) > MAX_PLAYERS_PER_TEAM:
        errors.append(f"Maksymalnie {MAX_PLAYERS_PER_TEAM} graczy w drużynie.")

    existing = {n.lower() for lst in cfg["groups"].values() for n in lst}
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
    if not errors:
        for p in players:
            real, why = check_character(p, cfg["world"])
            if why:
                errors.append(why)
            elif real.lower() in existing or real.lower() in {f.lower() for f in final}:
                errors.append(f"{real}: jest już w bazie.")
            else:
                final.append(real)
            time.sleep(0.5)

    if errors:
        finish(num, "Zgłoszenie odrzucone:\n\n" + "\n".join(f"- {e}" for e in errors), False)
        return

    cfg["groups"][team] = final
    Path("config.json").write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    subprocess.run(["git", "config", "user.name", "bot"], check=True)
    subprocess.run(["git", "config", "user.email", "bot@users.noreply.github.com"], check=True)
    subprocess.run(["git", "add", "config.json"], check=True)
    subprocess.run(["git", "commit", "-m", f"add team (issue #{num})"], check=True)
    subprocess.run(["git", "pull", "--rebase"], check=True)
    subprocess.run(["git", "push"], check=True)
    finish(num, f"Dodano drużynę „{team}” ({len(final)} graczy). Dane pojawią się na stronie po następnym snapshocie (właśnie go uruchamiam).", True)
    subprocess.run(["gh", "workflow", "run", "collect.yml"])  # odświeżenie danych; brak błędu, jeśli się nie uda


if __name__ == "__main__":
    main()
