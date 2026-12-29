// Party Analyzer – API do zakładania drużyn bez konta GitHub.
// Wdrażane razem ze stroną (Cloudflare Worker + assets). Endpointy:
//   POST /api/challenge  – sprawdza dane i wydaje kod do wpisania w komentarzu postaci na tibia.com
//   POST /api/verify     – sprawdza kod w komentarzu i zakłada zgłoszenie [TEAM] w repo
// Wymagane sekrety: GITHUB_TOKEN, CODE_SECRET, TURNSTILE_SECRET, ACTIONS_TOKEN (tylko dla harmonogramu)

const REPO = "Patryk1294/TeamsTibia";
const BRANCH = "main";
const TIBIA_API = "https://api.tibiadata.com/v5";   // endpoint postaci TibiaData (wersja 5)
const UA = "PartyAnalyzer-worker (https://github.com/" + REPO + ")";
const MIN_TEAM = 3, MAX_TEAM = 4;   // drużyny 3- lub 4-osobowe
const CODE_TTL_MS = 24 * 3600e3;
// Skąd pobierać dane postaci:
//   "tibiadata" – tylko TibiaData v5 (domyślnie)
//   "auto"      – najpierw TibiaData v5, a gdy się nie uda, odczyt strony tibia.com
//   "tibia.com" – tylko tibia.com
// Można nadpisać zmienną CHARACTER_SOURCE w ustawieniach Workera.
const CHARACTER_SOURCE = "tibiadata";
const TIBIA_COM = "https://www.tibia.com/community/?name=";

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
    notInTeam: p => `${p}: nie ma w żadnej drużynie.`,
    tempDown: "Dane postaci z Tibii są chwilowo niedostępne. Spróbuj ponownie za jakiś czas.",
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
    notInTeam: p => `${p}: is not in any team.`,
    tempDown: "Tibia character data is temporarily unavailable. Please try again later.",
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
    const ROUTES = { "/api/challenge": challenge, "/api/verify": verify, "/api/reclaim/challenge": reclaimChallenge, "/api/reclaim/verify": reclaimVerify };
    if (!ROUTES[url.pathname]) return json({ errors: ["Nie znaleziono."] }, 404);
    if ((+request.headers.get("content-length") || 0) > 4096) return json({ errors: ["Zbyt duże zapytanie."] }, 413);
    let body;
    try { body = await request.json(); } catch { return json({ errors: ["Niepoprawne dane."] }, 400); }
    try {
      return await ROUTES[url.pathname](body, env, request);
    } catch (e) {
      console.error("worker error:", e && e.message);
      return json({ errors: [pickMsg(body).server] }, 500);
    }
  },

  // Harmonogram Cloudflare (Cron Triggers): punktualnie uruchamia zbieranie danych w GitHub Actions.
  // Dwa harmonogramy: zwykły (co 30 min) i "server save" (tuż po 10:00 czasu polskiego, wymusza zapis).
  async scheduled(event, env, ctx) {
    let force = false;
    if (event.cron === SS_CRON) {
      // cron liczy w UTC, a 10:00 w Polsce to 08:00 albo 09:00 UTC: odpalamy oba, a działa tylko ten o 10:xx czasu polskiego
      const hour = +new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", hour: "2-digit", hourCycle: "h23" })
        .format(new Date(event.scheduledTime || Date.now()));
      if (hour !== 10) return;
      force = true;
    }
    ctx.waitUntil(dispatchCollect(env, force));
  },
};

const SS_CRON = "1 8,9 * * *";   // musi być taki sam jak w wrangler.jsonc

async function dispatchCollect(env, force = false) {
  if (!env.ACTIONS_TOKEN) { console.error("brak ACTIONS_TOKEN"); return; }
  const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/collect.yml/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.ACTIONS_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": UA, "X-GitHub-Api-Version": "2022-11-28", "content-type": "application/json" },
    body: JSON.stringify(force ? { ref: BRANCH, inputs: { force: "true" } } : { ref: BRANCH }),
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
// odpowiedź v4 ma postać pod character.character, v5 może mieć inny układ: szukamy obu
function pickChar(j) {
  const c = (j && j.character && j.character.character) || (j && j.character);
  return c && typeof c === "object" && typeof c.name === "string" ? c : null;
}
async function fetchCharacterTibiaData(name, attempts = 4) {
  // spacje w nicku: raz kodowane jako %20, raz jako + (TibiaData akceptuje oba, ale zdarza się, że jeden z nich zawodzi)
  const encs = [encodeURIComponent(name), name.split(" ").map(encodeURIComponent).join("+")];
  let last = "brak odpowiedzi", transient = true;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(`${TIBIA_API}/character/${encs[i % 2]}`, { headers: { "User-Agent": UA } });
      if (r.ok) {
        const c = pickChar(await r.json());
        if (c) return { name: c.name || "", world: c.world || "", comment: c.comment || "" };
        last = "nieoczekiwany format odpowiedzi API"; transient = true; break;   // nie traktujemy tego jak "brak postaci"
      }
      // TYMCZASOWA DIAGNOSTYKA: dopisuje początek odpowiedzi API do komunikatu błędu (usuń, gdy problem zniknie)
      const snippet = (await r.text()).replace(/\s+/g, " ").slice(0, 160);
      last = `HTTP ${r.status}${snippet ? ": " + snippet : ""}`;
      transient = r.status >= 500;
      if (!transient) break;
    } catch { last = "błąd połączenia"; transient = true; }
    if (i < attempts - 1) await sleep(1500 * (i + 1));
  }
  return { error: "TibiaData " + last, transient };
}

// ---------- tibia.com (odczyt strony postaci, tylko tekst, bez omijania zabezpieczeń) ----------
function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;|\u00a0/g, " ")
    .replace(/&#0*39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}
// Zwraca {name,world,comment} (name === "" gdy postać nie istnieje) albo null, gdy strony nie da się odczytać
function parseTibiaCom(html) {
  const text = htmlToText(html);
  if (/Could not find character/i.test(text)) return { name: "", world: "", comment: "" };
  if (!/Character Information/i.test(text)) return null;
  const pick = re => { const m = text.match(re); return m ? m[1].trim() : ""; };
  const name = pick(/\bName: (.+?) (?:Former Names:|Title:|Sex:|Vocation:)/);
  const world = pick(/(?<!Former )\bWorld: ([A-Za-z]+)/);
  const comment = pick(/\bComment: (.+?)(?: Account Status:| Account Information| Achievement Points:| Character Deaths| Deaths|$)/);
  if (!name || !world) return null;
  return { name, world, comment };
}
async function fetchCharacterDirect(name) {
  try {
    const r = await fetch(TIBIA_COM + encodeURIComponent(name).replace(/%20/g, "+"), { headers: { "User-Agent": UA, Accept: "text/html" } });
    const body = await r.text();
    if (!r.ok || /Just a moment|cf-chl|Attention Required/i.test(body.slice(0, 4000)))
      return { error: `tibia.com HTTP ${r.status}${/Just a moment|cf-chl/i.test(body.slice(0, 4000)) ? " (ochrona przed botami)" : ""}`, transient: true };
    const c = parseTibiaCom(body);
    if (!c) return { error: "tibia.com: nie udało się odczytać strony postaci", transient: true };
    return c;
  } catch { return { error: "tibia.com: błąd połączenia", transient: true }; }
}

async function lookupCharacter(name, env) {
  const mode = String((env && env.CHARACTER_SOURCE) || CHARACTER_SOURCE).toLowerCase();
  if (mode === "tibia.com") return fetchCharacterDirect(name);
  const api = await fetchCharacterTibiaData(name, mode === "auto" ? 2 : 4);
  if (!api.error || mode !== "auto") return api;
  // "auto": gdy TibiaData zawiodło, próbujemy odczytać stronę tibia.com
  const direct = await fetchCharacterDirect(name);
  return direct.error ? { error: api.error + " | " + direct.error, transient: api.transient && direct.transient } : direct;
}

async function checkCharacters(players, world, m, env) {
  const chars = [];
  for (const p of players) { chars.push(await lookupCharacter(p, env)); await sleep(300); }
  const errors = [], names = [];
  let realWorld = world, unavailable = false;
  chars.forEach((c, i) => {
    const p = players[i];
    if (c.error && c.transient) { unavailable = true; names.push(p); }   // API Tibii niedostępne: nie da się sprawdzić
    else if (c.error) errors.push(m.charFail(p, c.error));
    else if (!c.name) errors.push(m.notFound(p));
    else if (c.world.toLowerCase() !== world.toLowerCase()) errors.push(m.wrongWorld(c.name, c.world, world));
    else { names.push(c.name); realWorld = c.world; }
  });
  return { errors, chars, names, world: realWorld, unavailable };
}

// ---------- kod weryfikacyjny (bezstanowy, HMAC) ----------
async function makeCode(secret, world, team, players, t, prefix = "PA-") {
  if (!secret) throw new Error("brak CODE_SECRET");
  const payload = [world.toLowerCase(), team.toLowerCase(), ...players.map(p => p.toLowerCase()).sort(), t].join("|");
  const key = await crypto.subtle.importKey("raw", enc(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc(payload)));
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 znaki bez mylących (0/O, 1/I)
  let out = "";
  for (let i = 0; i < 8; i++) out += A[sig[i] % A.length];
  return prefix + out;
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
  const ch = await checkCharacters(inp.players, inp.world, m, env);
  if (ch.errors.length) return json({ errors: ch.errors }, 422);
  const t = Date.now();
  const code = await makeCode(env.CODE_SECRET, ch.world, inp.team, ch.names, t);
  return json({ code, t, expiresAt: t + CODE_TTL_MS, world: ch.world, players: ch.names, unverified: ch.unavailable });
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
  const ch = await checkCharacters(inp.players, inp.world, m, env);
  if (ch.errors.length) return json({ errors: ch.errors }, 422);
  const code = await makeCode(env.CODE_SECRET, inp.world, inp.team, inp.players, t);
  const found = ch.chars.some(c => (c.comment || "").replace(/\s+/g, "").toUpperCase().includes(code));
  const data = JSON.stringify({ team: inp.team, world: ch.world, players: ch.names });
  if (!found) {
    if (!ch.unavailable) return json({ errors: [m.noCode] }, 422);
    // API postaci Tibii niedostępne: komentarza nie da się sprawdzić automatycznie -> ręczna weryfikacja przez administratora
    await createIssue(env, "[REVIEW] " + inp.team,
      "Zgłoszenie do ręcznej weryfikacji (API postaci Tibii było niedostępne).\n\n" +
      `Sprawdź na tibia.com, czy w komentarzu którejś z postaci jest kod: **${code}**\n` +
      "Jeśli jest, dodaj etykietę `approved`, a drużyna zostanie dodana. Jeśli nie, zamknij zgłoszenie.\n\n```json\n" + data + "\n```");
    return json({ ok: true, pending: true, team: inp.team, world: ch.world });
  }

  // 3. zgłoszenie [TEAM] (przetwarza je akcja add-team w GitHub Actions)
  await createIssue(env, "[TEAM] " + inp.team, "Zgłoszenie drużyny zweryfikowane kodem w komentarzu postaci.\n\n```json\n" + data + "\n```");
  return json({ ok: true, team: inp.team, world: ch.world });
}

async function createIssue(env, title, body) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/issues`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": UA, "X-GitHub-Api-Version": "2022-11-28", "content-type": "application/json" },
    body: JSON.stringify({ title, body }),
  });
  if (!r.ok) throw new Error("issue " + r.status);
}

// ---------- odzyskiwanie nicku (usunięcie własnej postaci z drużyny) ----------
function findInConfig(cfg, nick) {
  for (const [team, v] of Object.entries(cfg.groups || {})) {
    const list = Array.isArray(v) ? v : v.players || [];
    const hit = list.find(n => n.toLowerCase() === nick.toLowerCase());
    if (hit) return { team, nick: hit, world: Array.isArray(v) ? cfg.world : v.world || cfg.world };
  }
  return null;
}

async function reclaimChallenge(b, env, request) {
  const m = pickMsg(b);
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json({ errors: [m.bot] }, 403);
  const nick = norm(b.nick);
  if (!NICK_RE.test(nick)) return json({ errors: [m.badNick(nick)] }, 400);
  const f = findInConfig(await loadConfig(env), nick);
  if (!f) return json({ errors: [m.notInTeam(nick)] }, 404);
  const t = Date.now();
  const code = await makeCode(env.CODE_SECRET, "reclaim", f.team, [f.nick], t, "RN-");
  return json({ code, t, expiresAt: t + CODE_TTL_MS, nick: f.nick, team: f.team, world: f.world });
}

async function reclaimVerify(b, env, request) {
  const m = pickMsg(b);
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json({ errors: [m.bot] }, 403);
  const nick = norm(b.nick);
  if (!NICK_RE.test(nick)) return json({ errors: [m.badNick(nick)] }, 400);
  const t = Number(b.t), now = Date.now();
  if (!Number.isFinite(t) || t > now + 60e3 || now - t > CODE_TTL_MS) return json({ errors: [m.expired] }, 400);

  const f = findInConfig(await loadConfig(env), nick);
  if (!f) return json({ errors: [m.notInTeam(nick)] }, 404);
  const code = await makeCode(env.CODE_SECRET, "reclaim", f.team, [f.nick], t, "RN-");

  // kod musi być w komentarzu właśnie tej postaci (dowód, że to jej właściciel)
  const c = await lookupCharacter(f.nick, env);
  if (c.error) return c.transient ? json({ errors: [m.tempDown] }, 503) : json({ errors: [m.charFail(f.nick, c.error)] }, 422);
  if (!c.name) return json({ errors: [m.notFound(f.nick)] }, 422);
  if (c.name.toLowerCase() !== f.nick.toLowerCase() || !(c.comment || "").replace(/\s+/g, "").toUpperCase().includes(code))
    return json({ errors: [m.noCode] }, 422);

  await createIssue(env, "[REMOVE] " + f.nick,
    "Usunięcie nicku z drużyny, zweryfikowane kodem w komentarzu postaci.\n\n```json\n" +
    JSON.stringify({ nick: f.nick, team: f.team, world: f.world }) + "\n```");
  return json({ ok: true, nick: f.nick, team: f.team });
}
