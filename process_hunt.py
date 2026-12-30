"""Dopisuje sesję polowania ze zgłoszenia [HUNT] (założonego przez Workera) do data/hunts.json.
Treść zgłoszenia jest tylko parsowana i ponownie sprawdzana."""
import hashlib, json, os, re, subprocess
from datetime import datetime
from pathlib import Path
from process_team import finish, norm, players_of

HUNTS = Path("data/hunts.json")
NICK_RE = re.compile(r"^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ' -]{1,28}$")
INT_FIELDS = ("loot", "supplies", "balance", "damage", "healing")


def iso(s):
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ")


def validate(s, cfg):
    """Zwraca tekst błędu albo None."""
    try:
        if not isinstance(s["team"], str) or s["team"] not in cfg["groups"]:
            return "Drużyna nie istnieje w bazie."
        members = {n.lower() for n in players_of(cfg["groups"][s["team"]])}
        pl = s["players"]
        if not (2 <= len(pl) <= 10):
            return "Niepoprawna liczba graczy."
        for p in pl:
            if not NICK_RE.match(p["name"]) or p["name"].lower() not in members:
                return f"Gracz {p['name']} nie należy do drużyny {s['team']}."
            if any(not isinstance(p[f], int) or isinstance(p[f], bool) for f in INT_FIELDS) or p["balance"] != p["loot"] - p["supplies"]:
                return "Niepoprawne dane gracza."
        for f in ("loot", "supplies", "balance"):
            if not isinstance(s[f], int) or sum(p[f] for p in pl) != s[f]:
                return "Sumy graczy nie zgadzają się z podsumowaniem."
        dur = int((iso(s["end"]) - iso(s["start"])).total_seconds())
        if dur != s["durationSec"] or not (0 < dur <= 86400):
            return "Niepoprawny czas sesji."
        spot = norm(s["spot"])
        if not (2 <= len(spot) <= 60):
            return "Niepoprawna nazwa spota."
        raw = "|".join([s["team"].lower(), s["start"], s["end"], str(s["loot"]), str(s["supplies"])])
        if hashlib.sha256(raw.encode()).hexdigest()[:16] != s["id"]:
            return "Niepoprawny identyfikator sesji."
    except Exception as e:
        return f"Niepoprawny format zgłoszenia ({type(e).__name__})."
    return None


def main():
    body = os.environ["ISSUE_BODY"] or ""
    num = os.environ["ISSUE_NUMBER"]
    m = re.search(r"```json\s*(\{.*?\})\s*```", body, re.S)
    try:
        s = json.loads(m.group(1))
    except Exception:
        finish(num, "Nie udało się odczytać zgłoszenia.", False)
        return
    cfg = json.loads(Path("config.json").read_text(encoding="utf-8"))
    err = validate(s, cfg)
    if err:
        finish(num, "Sesja odrzucona: " + err, False)
        return
    data = json.loads(HUNTS.read_text(encoding="utf-8")) if HUNTS.exists() else {"sessions": []}
    if any(x["id"] == s["id"] for x in data["sessions"]):
        finish(num, "Ta sesja jest już zapisana.", False)
        return
    s["spot"] = norm(s["spot"])
    data["sessions"].append(s)
    data["sessions"].sort(key=lambda x: x["start"])
    HUNTS.parent.mkdir(exist_ok=True)
    # jedna sesja w linii: diffy w gicie są czytelne i łatwo się scalają
    lines = ",\n".join(json.dumps(x, ensure_ascii=False, separators=(",", ":")) for x in data["sessions"])
    HUNTS.write_text('{"sessions":[\n' + lines + "\n]}\n", encoding="utf-8")
    subprocess.run(["git", "config", "user.name", "bot"], check=True)
    subprocess.run(["git", "config", "user.email", "bot@users.noreply.github.com"], check=True)
    subprocess.run(["git", "add", "data/hunts.json"], check=True)
    subprocess.run(["git", "commit", "-m", f"add hunt session (issue #{num})"], check=True)
    subprocess.run(["git", "pull", "--rebase"], check=True)
    subprocess.run(["git", "push"], check=True)
    finish(num, f"Zapisano sesję: {s['team']}, {s['spot']} ({len(s['players'])} graczy).", True)


if __name__ == "__main__":
    main()
