// Party Analyzer – API do zakładania drużyn bez konta GitHub.
// Wdrażane razem ze stroną (Cloudflare Worker + assets). Endpointy:
//   POST /api/challenge  – sprawdza dane i wydaje kod do wpisania w komentarzu postaci na tibia.com
//   POST /api/verify     – sprawdza kod w komentarzu i zakłada zgłoszenie [TEAM] w repo
// Wymagane sekrety: GITHUB_TOKEN, CODE_SECRET, TURNSTILE_SECRET

const REPO = "Patryk1294/TeamsTibia";
const BRANCH = "main";
const TIBIA_API = "https://api.tibiadata.com/v4";
const UA = "PartyAnalyzer-worker (https://github.com/" + REPO + ")";
const MIN_TEAM = 3, MAX_TEAM = 4;   // drużyny 3- lub 4-osobowe
const CODE_TTL_MS = 24 * 3600e3;

const LETTERS = "A-Za-zÀ-ÖØ-öø-ÿ";
const NICK_RE = new RegExp(`^[${LETTERS}][${LETTERS}' -]{1,28}$`);
const TEAM_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_ '’.-]{2,29}$/u;
const WORLD_RE = /^[A-Za-z]{3,20}$/;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const norm = s => String(s ?? "").replace(/\s+/g, " ").trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const enc = s => new TextEncoder().encode(s);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return json({ errors: ["Niedozwolona metoda."] }, 405);
    if (url.pathname !== "/api/challenge" && url.pathname !== "/api/verify") return json({ errors: ["Nie znaleziono."] }, 404);
    if ((+request.headers.get("content-length") || 0) > 4096) return json({ errors: ["Zbyt duże zapytanie."] }, 413);
    let body;
    try { body = await request.json(); } catch { return json({ errors: ["Niepoprawne dane."] }, 400); }
    try {
      return url.pathname === "/api/challenge" ? await challenge(body, env, request) : await verify(body, env, request);
    } catch (e) {
      console.error("worker error:", e && e.message);
      return json({ errors: ["Błąd serwera. Spróbuj ponownie za chwilę."] }, 500);
    }
  },
};

// ---------- walidacja ----------
function parseInput(b) {
  const errors = [];
  const team = norm(b.team), world = norm(b.world);
  const players = Array.isArray(b.players) ? b.players.map(norm) : [];
  if (!WORLD_RE.test(world)) errors.push("Niepoprawna nazwa serwera (same litery, np. Antica).");
  if (!TEAM_RE.test(team)) errors.push("Nazwa drużyny: 3–30 znaków (litery, cyfry, spacje, - ' .).");
  if (players.length < MIN_TEAM || players.length > MAX_TEAM) errors.push(`Drużyna musi mieć ${MIN_TEAM} lub ${MAX_TEAM} graczy.`);
  const seen = new Set();
  for (const p of players) {
    if (!NICK_RE.test(p)) errors.push(`${p}: niepoprawny nick.`);
    else if (seen.has(p.toLowerCase())) errors.push(`${p}: powtórzony na liście.`);
    seen.add(p.toLowerCase());
  }
  return { team, world, players, errors };
}

async function loadConfig(env) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/contents/config.json?ref=${BRANCH}`, {
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github.raw+json", "User-Agent": UA, "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (!r.ok) throw new Error("config " + r.status);
  return JSON.parse(await r.text());
}

// 1. krok: czy drużyna / któryś nick już istnieje w bazie
function duplicateErrors(cfg, inp) {
  const errors = [];
  const teams = Object.keys(cfg.groups || {}).map(x => x.toLowerCase());
  const nicks = new Set(Object.values(cfg.groups || {}).flatMap(v => (Array.isArray(v) ? v : v.players || [])).map(n => n.toLowerCase()));
  if (teams.includes(inp.team.toLowerCase())) errors.push(`Drużyna „${inp.team}” już istnieje.`);
  for (const p of inp.players) if (nicks.has(p.toLowerCase())) errors.push(`${p}: jest już w bazie (należy do innej drużyny).`);
  return errors;
}

// ---------- Tibia ----------
async function fetchCharacter(name) {
  let last = "brak odpowiedzi";
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`${TIBIA_API}/character/${encodeURIComponent(name)}`, { headers: { "User-Agent": UA } });
      if (r.ok) {
        const c = (await r.json()).character.character;
        return { name: c.name || "", world: c.world || "", comment: c.comment || "" };
      }
      // TYMCZASOWA DIAGNOSTYKA: dopisuje początek odpowiedzi API do komunikatu błędu (usuń, gdy problem zniknie)
      const snippet = (await r.text()).replace(/\s+/g, " ").slice(0, 160);
      last = `HTTP ${r.status}${snippet ? ": " + snippet : ""}`;
    } catch { last = "błąd połączenia"; }
    await sleep(1500 * (i + 1));
  }
  return { error: last };
}

async function checkCharacters(players, world) {
  const chars = await Promise.all(players.map(fetchCharacter));
  const errors = [], names = [];
  let realWorld = world;
  chars.forEach((c, i) => {
    const p = players[i];
    if (c.error) errors.push(`${p}: nie udało się sprawdzić postaci (${c.error}). Spróbuj ponownie za chwilę.`);
    else if (!c.name) errors.push(`${p}: nie znaleziono takiej postaci w Tibii.`);
    else if (c.world.toLowerCase() !== world.toLowerCase()) errors.push(`${c.name}: gra na serwerze ${c.world}, a drużyna ma być z serwera ${world}.`);
    else { names.push(c.name); realWorld = c.world; }
  });
  return { errors, chars, names, world: realWorld };
}

// ---------- kod weryfikacyjny (bezstanowy, HMAC) ----------
async function makeCode(secret, world, team, players, t) {
  if (!secret) throw new Error("brak CODE_SECRET");
  const payload = [world.toLowerCase(), team.toLowerCase(), ...players.map(p => p.toLowerCase()).sort(), t].join("|");
  const key = await crypto.subtle.importKey("raw", enc(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc(payload)));
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 znaki bez mylących (0/O, 1/I)
  let out = "";
  for (let i = 0; i < 8; i++) out += A[sig[i] % A.length];
  return "PA-" + out;
}

// ---------- Turnstile ----------
async function turnstileOk(token, env, request) {
  if (!env.TURNSTILE_SECRET) throw new Error("brak TURNSTILE_SECRET");
  if (!token || typeof token !== "string") return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.append("remoteip", ip);
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  return !!(await r.json()).success;
}
const BOT_ERR = { errors: ["Weryfikacja antybotowa nie powiodła się. Poczekaj, aż pojawi się zielony znaczek, i spróbuj ponownie."] };

// ---------- endpointy ----------
async function challenge(b, env, request) {
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json(BOT_ERR, 403);
  const inp = parseInput(b);
  if (inp.errors.length) return json({ errors: inp.errors }, 400);
  const dup = duplicateErrors(await loadConfig(env), inp);
  if (dup.length) return json({ errors: dup }, 409);
  const ch = await checkCharacters(inp.players, inp.world);
  if (ch.errors.length) return json({ errors: ch.errors }, 422);
  const t = Date.now();
  const code = await makeCode(env.CODE_SECRET, ch.world, inp.team, ch.names, t);
  return json({ code, t, expiresAt: t + CODE_TTL_MS, world: ch.world, players: ch.names });
}

async function verify(b, env, request) {
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json(BOT_ERR, 403);
  const inp = parseInput(b);
  if (inp.errors.length) return json({ errors: inp.errors }, 400);
  const t = Number(b.t), now = Date.now();
  if (!Number.isFinite(t) || t > now + 60e3 || now - t > CODE_TTL_MS)
    return json({ errors: ["Kod wygasł albo jest niepoprawny. Wygeneruj nowy."] }, 400);

  // 1. czy nicki / nazwa drużyny nie istnieją już w bazie
  const dup = duplicateErrors(await loadConfig(env), inp);
  if (dup.length) return json({ errors: dup }, 409);

  // 2. czy postacie istnieją na tym serwerze i czy którakolwiek ma kod w komentarzu
  const ch = await checkCharacters(inp.players, inp.world);
  if (ch.errors.length) return json({ errors: ch.errors }, 422);
  const code = await makeCode(env.CODE_SECRET, inp.world, inp.team, inp.players, t);
  const found = ch.chars.some(c => c.comment.replace(/\s+/g, "").toUpperCase().includes(code));
  if (!found)
    return json({ errors: ["Nie znaleziono kodu w komentarzu żadnej z postaci. Zapisz komentarz na tibia.com, odczekaj kilka minut (dane w TibiaData odświeżają się z opóźnieniem) i spróbuj ponownie."] }, 422);

  // 3. zgłoszenie [TEAM] (przetwarza je akcja add-team w GitHub Actions)
  const issueBody = "Zgłoszenie drużyny zweryfikowane kodem w komentarzu postaci.\n\n```json\n" +
    JSON.stringify({ team: inp.team, world: ch.world, players: ch.names }) + "\n```";
  const r = await fetch(`https://api.github.com/repos/${REPO}/issues`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": UA, "X-GitHub-Api-Version": "2022-11-28", "content-type": "application/json" },
    body: JSON.stringify({ title: "[TEAM] " + inp.team, body: issueBody }),
  });
  if (!r.ok) throw new Error("issue " + r.status);
  return json({ ok: true, team: inp.team, world: ch.world });
}
