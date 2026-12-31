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
        pers = s.get("personal")
        if pers is not None:
            if not isinstance(pers, dict) or not isinstance(pers.get("kills"), dict) or len(pers["kills"]) > 80:
                return "Niepoprawny log osobisty."
            for f in ("rawXp", "xp", "killsTotal"):
                if not isinstance(pers.get(f), int) or isinstance(pers.get(f), bool) or pers[f] < 0:
                    return "Niepoprawny log osobisty."
            if any(not isinstance(k, str) or not isinstance(v, int) or v < 0 for k, v in pers["kills"].items()) or sum(pers["kills"].values()) != pers["killsTotal"]:
                return "Niepoprawny log osobisty."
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
    existing = next((x for x in data["sessions"] if x["id"] == s["id"]), None)
    if s.get("merge"):
        # dopisanie logu osobistego do już zapisanej sesji
        if existing is None or not s.get("personal"):
            finish(num, "Nie ma takiej sesji do uzupełnienia.", False)
            return
        if existing.get("personal"):
            finish(num, "Do tej sesji dopisano już log osobisty.", False)
            return
        existing["personal"] = {k: s["personal"][k] for k in ("rawXp", "xp", "killsTotal", "kills")}
        msg = f"Dopisano log osobisty do sesji: {existing['team']}, {existing['spot']}."
    else:
        if existing is not None:
            finish(num, "Ta sesja jest już zapisana.", False)
            return
        s["spot"] = norm(s["spot"])
        s.pop("merge", None)
        if s.get("personal"):
            s["personal"] = {k: s["personal"][k] for k in ("rawXp", "xp", "killsTotal", "kills")}
        data["sessions"].append(s)
        msg = f"Zapisano sesję: {s['team']}, {s['spot']} ({len(s['players'])} graczy)" + (", z logiem osobistym." if s.get("personal") else ".")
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
    finish(num, msg, True)


if __name__ == "__main__":
    main()
