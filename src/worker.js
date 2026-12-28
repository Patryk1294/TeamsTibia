// Party Analyzer – API do zakładania drużyn bez konta GitHub.
// Wdrażane razem ze stroną (Cloudflare Worker + assets). Endpointy:
//   POST /api/challenge  – sprawdza dane i wydaje kod do wpisania w komentarzu postaci na tibia.com
//   POST /api/verify     – sprawdza kod w komentarzu i zakłada zgłoszenie [TEAM] w repo
// Wymagane sekrety: GITHUB_TOKEN, CODE_SECRET, TURNSTILE_SECRET, ACTIONS_TOKEN (tylko dla harmonogramu)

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

// Komunikaty dla użytkownika (język wybrany na stronie, pole "lang" w zapytaniu)
const MSG = {
  pl: {
    bot: "Weryfikacja antybotowa nie powiodła się. Poczekaj, aż pojawi się zielony znaczek, i spróbuj ponownie.",
    server: "Błąd serwera. Spróbuj ponownie za chwilę.",
    world: "Niepoprawna nazwa serwera (same litery, np. Antica).",
    team: "Nazwa drużyny: 3–30 znaków (litery, cyfry, spacje, - ' .).",
    size: (a, b) => `Drużyna musi mieć ${a} lub ${b} graczy.`,
    badNick: p => `${p}: niepoprawny nick.`,
    repeated: p => `${p}: powtórzony na liście.`,
    teamExists: t => `Drużyna „${t}” już istnieje.`,
    inDb: p => `${p}: jest już w bazie (należy do innej drużyny).`,
    charFail: (p, why) => `${p}: nie udało się sprawdzić postaci (${why}). Spróbuj ponownie za chwilę.`,
    notFound: p => `${p}: nie znaleziono takiej postaci w Tibii.`,
    wrongWorld: (n, w, want) => `${n}: gra na serwerze ${w}, a drużyna ma być z serwera ${want}.`,
    expired: "Kod wygasł albo jest niepoprawny. Wygeneruj nowy.",
    noCode: "Nie znaleziono kodu w komentarzu żadnej z postaci. Zapisz komentarz na tibia.com, odczekaj kilka minut (dane w TibiaData odświeżają się z opóźnieniem) i spróbuj ponownie.",
  },
  en: {
    bot: "The anti-bot check failed. Wait for the green check mark to appear and try again.",
    server: "Server error. Please try again in a moment.",
    world: "Invalid server name (letters only, e.g. Antica).",
    team: "Team name: 3–30 characters (letters, digits, spaces, - ' .).",
    size: (a, b) => `A team must have ${a} or ${b} players.`,
    badNick: p => `${p}: invalid nickname.`,
    repeated: p => `${p}: duplicated in the list.`,
    teamExists: t => `Team “${t}” already exists.`,
    inDb: p => `${p}: is already in the database (belongs to another team).`,
    charFail: (p, why) => `${p}: could not check the character (${why}). Please try again in a moment.`,
    notFound: p => `${p}: no such character found in Tibia.`,
    wrongWorld: (n, w, want) => `${n}: plays on server ${w}, but the team must be from server ${want}.`,
    expired: "The code has expired or is invalid. Generate a new one.",
    noCode: "The code was not found in the comment of any character. Save the comment on tibia.com, wait a few minutes (TibiaData refreshes with a delay) and try again.",
  },
};
const pickMsg = b => MSG[b && b.lang === "en" ? "en" : "pl"];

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
      return json({ errors: [pickMsg(body).server] }, 500);
    }
  },

  // Harmonogram Cloudflare (Cron Triggers): punktualnie uruchamia zbieranie danych w GitHub Actions.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dispatchCollect(env));
  },
};

async function dispatchCollect(env) {
  if (!env.ACTIONS_TOKEN) { console.error("brak ACTIONS_TOKEN"); return; }
  const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/collect.yml/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.ACTIONS_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": UA, "X-GitHub-Api-Version": "2022-11-28", "content-type": "application/json" },
    body: JSON.stringify({ ref: BRANCH }),
  });
  if (r.status !== 204) console.error("dispatch collect failed:", r.status, (await r.text()).slice(0, 200));
}

// ---------- walidacja ----------
function parseInput(b, m) {
  const errors = [];
  const team = norm(b.team), world = norm(b.world);
  const players = Array.isArray(b.players) ? b.players.map(norm) : [];
  if (!WORLD_RE.test(world)) errors.push(m.world);
  if (!TEAM_RE.test(team)) errors.push(m.team);
  if (players.length < MIN_TEAM || players.length > MAX_TEAM) errors.push(m.size(MIN_TEAM, MAX_TEAM));
  const seen = new Set();
  for (const p of players) {
    if (!NICK_RE.test(p)) errors.push(m.badNick(p));
    else if (seen.has(p.toLowerCase())) errors.push(m.repeated(p));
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
function duplicateErrors(cfg, inp, m) {
  const errors = [];
  const teams = Object.keys(cfg.groups || {}).map(x => x.toLowerCase());
  const nicks = new Set(Object.values(cfg.groups || {}).flatMap(v => (Array.isArray(v) ? v : v.players || [])).map(n => n.toLowerCase()));
  if (teams.includes(inp.team.toLowerCase())) errors.push(m.teamExists(inp.team));
  for (const p of inp.players) if (nicks.has(p.toLowerCase())) errors.push(m.inDb(p));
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

async function checkCharacters(players, world, m) {
  const chars = await Promise.all(players.map(fetchCharacter));
  const errors = [], names = [];
  let realWorld = world;
  chars.forEach((c, i) => {
    const p = players[i];
    if (c.error) errors.push(m.charFail(p, c.error));
    else if (!c.name) errors.push(m.notFound(p));
    else if (c.world.toLowerCase() !== world.toLowerCase()) errors.push(m.wrongWorld(c.name, c.world, world));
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

// ---------- endpointy ----------
async function challenge(b, env, request) {
  const m = pickMsg(b);
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json({ errors: [m.bot] }, 403);
  const inp = parseInput(b, m);
  if (inp.errors.length) return json({ errors: inp.errors }, 400);
  const dup = duplicateErrors(await loadConfig(env), inp, m);
  if (dup.length) return json({ errors: dup }, 409);
  const ch = await checkCharacters(inp.players, inp.world, m);
  if (ch.errors.length) return json({ errors: ch.errors }, 422);
  const t = Date.now();
  const code = await makeCode(env.CODE_SECRET, ch.world, inp.team, ch.names, t);
  return json({ code, t, expiresAt: t + CODE_TTL_MS, world: ch.world, players: ch.names });
}

async function verify(b, env, request) {
  const m = pickMsg(b);
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json({ errors: [m.bot] }, 403);
  const inp = parseInput(b, m);
  if (inp.errors.length) return json({ errors: inp.errors }, 400);
  const t = Number(b.t), now = Date.now();
  if (!Number.isFinite(t) || t > now + 60e3 || now - t > CODE_TTL_MS)
    return json({ errors: [m.expired] }, 400);

  // 1. czy nicki / nazwa drużyny nie istnieją już w bazie
  const dup = duplicateErrors(await loadConfig(env), inp, m);
  if (dup.length) return json({ errors: dup }, 409);

  // 2. czy postacie istnieją na tym serwerze i czy którakolwiek ma kod w komentarzu
  const ch = await checkCharacters(inp.players, inp.world, m);
  if (ch.errors.length) return json({ errors: ch.errors }, 422);
  const code = await makeCode(env.CODE_SECRET, inp.world, inp.team, inp.players, t);
  const found = ch.chars.some(c => c.comment.replace(/\s+/g, "").toUpperCase().includes(code));
  if (!found)
    return json({ errors: [m.noCode] }, 422);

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
