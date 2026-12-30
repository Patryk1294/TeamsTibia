"""Zmiany w drużynie zgłoszone przez jej lidera (zgłoszenia [MANAGE] zakładane przez Workera po sprawdzeniu sesji).
Każda zmiana jest sprawdzana ponownie względem aktualnego config.json."""
import json, os, re, subprocess
from pathlib import Path
from process_team import finish, norm, TEAM_RE

MIN_TEAM_SIZE, MAX_TEAM_SIZE = 3, 4
NICK_RE = re.compile(r"^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ' -]{1,28}$")
HUNTS = Path("data/hunts.json")


def eq(a, b):
    return str(a).lower() == str(b).lower()


def as_entry(cfg, key):
    """Zwraca wpis drużyny w formacie {world, players, ...}; stary zapis (sama lista) jest zamieniany na nowy."""
    v = cfg["groups"][key]
    if isinstance(v, list):
        v = {"world": cfg.get("world"), "players": v}
        cfg["groups"][key] = v
    return v


def apply(cfg, req):
    """Zwraca (komunikat, ok). Zmienia cfg w miejscu."""
    action = req.get("action")
    key = next((g for g in cfg["groups"] if eq(g, norm(req.get("team", "")))), None)
    if key is None:
        return "Drużyna już nie istnieje.", False
    v = as_entry(cfg, key)
    players, leader = v["players"], v.get("leader", "")
    actor = next((n for n in players if eq(n, norm(req.get("actor", "")))), None)
    if actor is None:
        return f"Nick {req.get('actor')} nie jest już w drużynie „{key}”.", False
    target = next((n for n in players if eq(n, norm(req.get("target", "")))), None)

    if action == "claim":
        if leader:
            return f"Drużyna ma już lidera ({leader}).", False
        v["leader"] = actor
        return f"{actor} został liderem drużyny „{key}”.", True
    if not leader or not eq(leader, actor):
        return f"Tylko lider ({leader or '–'}) może zmieniać drużynę.", False

    if action == "rename":
        name = norm(req.get("name", ""))
        if not TEAM_RE.match(name):
            return "Niepoprawna nazwa drużyny.", False
        if any(eq(g, name) and not eq(g, key) for g in cfg["groups"]):
            return f"Drużyna „{name}” już istnieje.", False
        cfg["groups"] = {(name if g == key else g): cfg["groups"][g] for g in cfg["groups"]}
        req["_renamed"] = (key, name)
        return f"Zmieniono nazwę drużyny „{key}” na „{name}”.", True
    if action == "remove":
        if target is None:
            return "Tego gracza nie ma w drużynie.", False
        if eq(target, leader):
            return "Lidera nie można usunąć.", False
        if len(players) - 1 < MIN_TEAM_SIZE:
            return f"Drużyna musi mieć co najmniej {MIN_TEAM_SIZE} graczy.", False
        players.remove(target)
        return f"Usunięto {target} z drużyny „{key}”.", True
    if action == "transfer":
        if target is None or eq(target, actor):
            return "Niepoprawny gracz.", False
        v["leader"] = target
        return f"Nowy lider drużyny „{key}”: {target}.", True
    if action == "add":
        nick = norm(req.get("target", ""))
        if not NICK_RE.match(nick):
            return "Niepoprawny nick.", False
        if len(players) >= MAX_TEAM_SIZE:
            return f"Drużyna ma już {MAX_TEAM_SIZE} graczy.", False
        if any(eq(n, nick) for g in cfg["groups"] for n in as_entry(cfg, g)["players"]):
            return f"{nick} jest już w jakiejś drużynie.", False
        players.append(nick)
        return f"Dodano {nick} do drużyny „{key}”.", True
    if action == "disband":
        del cfg["groups"][key]
        return f"Rozwiązano drużynę „{key}”.", True
    return "Nieznana akcja.", False


def rename_in_hunts(old, new):
    if not HUNTS.exists():
        return False
    data = json.loads(HUNTS.read_text(encoding="utf-8"))
    changed = False
    for s in data.get("sessions", []):
        if eq(s.get("team", ""), old):
            s["team"] = new
            changed = True
    if changed:
        lines = ",\n".join(json.dumps(x, ensure_ascii=False, separators=(",", ":")) for x in data["sessions"])
        HUNTS.write_text('{"sessions":[\n' + lines + "\n]}\n", encoding="utf-8")
    return changed


def main():
    body = os.environ["ISSUE_BODY"] or ""
    num = os.environ["ISSUE_NUMBER"]
    m = re.search(r"```json\s*(\{.*?\})\s*```", body, re.S)
    try:
        req = json.loads(m.group(1))
        assert isinstance(req, dict)
    except Exception:
        finish(num, "Nie udało się odczytać zgłoszenia.", False)
        return
    cfg = json.loads(Path("config.json").read_text(encoding="utf-8"))
    msg, ok = apply(cfg, req)
    if not ok:
        finish(num, "Zmiana odrzucona: " + msg, False)
        return
    Path("config.json").write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    files = ["config.json"]
    if req.get("_renamed") and rename_in_hunts(*req["_renamed"]):
        files.append("data/hunts.json")
    subprocess.run(["git", "config", "user.name", "bot"], check=True)
    subprocess.run(["git", "config", "user.email", "bot@users.noreply.github.com"], check=True)
    subprocess.run(["git", "add", *files], check=True)
    subprocess.run(["git", "commit", "-m", f"manage team: {req.get('action')} (issue #{num})"], check=True)
    subprocess.run(["git", "pull", "--rebase"], check=True)
    subprocess.run(["git", "push"], check=True)
    finish(num, msg, True)


if __name__ == "__main__":
    main()
