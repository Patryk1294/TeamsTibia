"""Usuwa nick z drużyny na podstawie zgłoszenia [REMOVE] założonego przez Workera
(po sprawdzeniu kodu w komentarzu postaci). Treść zgłoszenia jest tylko parsowana i sprawdzana."""
import json, os, re, subprocess
from pathlib import Path
from process_team import finish, norm, players_of


def main():
    body = os.environ["ISSUE_BODY"] or ""
    num = os.environ["ISSUE_NUMBER"]
    m = re.search(r"```json\s*(\{.*?\})\s*```", body, re.S)
    try:
        req = json.loads(m.group(1))
        nick, team = norm(req["nick"]), norm(req["team"])
    except Exception:
        finish(num, "Nie udało się odczytać zgłoszenia.", False)
        return

    cfg = json.loads(Path("config.json").read_text(encoding="utf-8"))
    key = next((g for g in cfg["groups"] if g.lower() == team.lower()), None)
    if key is None:
        finish(num, f"Drużyna „{team}” już nie istnieje, więc nie ma czego usuwać.", False)
        return
    plist = players_of(cfg["groups"][key])
    idx = next((i for i, n in enumerate(plist) if n.lower() == nick.lower()), None)
    if idx is None:
        finish(num, f"Nick „{nick}” nie jest już w drużynie „{key}”.", False)
        return

    removed = plist.pop(idx)
    left = len(plist)
    if left == 0:
        del cfg["groups"][key]
    Path("config.json").write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    subprocess.run(["git", "config", "user.name", "bot"], check=True)
    subprocess.run(["git", "config", "user.email", "bot@users.noreply.github.com"], check=True)
    subprocess.run(["git", "add", "config.json"], check=True)
    subprocess.run(["git", "commit", "-m", f"remove player (issue #{num})"], check=True)
    subprocess.run(["git", "pull", "--rebase"], check=True)
    subprocess.run(["git", "push"], check=True)
    note = ", drużyna została usunięta (brak graczy)" if left == 0 else ""
    finish(num, f"Usunięto nick „{removed}” z drużyny „{key}” (pozostało graczy: {left}{note}).", True)


if __name__ == "__main__":
    main()
