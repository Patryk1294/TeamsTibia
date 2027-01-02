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
    notLeader: l => `Tylko lider drużyny może nią zarządzać (lider: ${l}).`,
    sessionBad: "Sesja zarządzania wygasła albo jest niepoprawna. Zaloguj się ponownie (wygeneruj nowy kod).",
    hasLeader: l => `Drużyna ma już lidera (${l}).`,
    notMember: n => `${n}: nie jest członkiem tej drużyny.`,
    cantRemoveLeader: "Lidera nie można usunąć. Najpierw przekaż rolę lidera albo rozwiąż drużynę.",
    tooFew: n => `Drużyna musi mieć co najmniej ${n} graczy.`,
    teamFull: n => `Drużyna ma już maksymalną liczbę graczy (${n}).`,
    confirmBad: "Wpisz nazwę drużyny, aby potwierdzić rozwiązanie.",
    badAction: "Nieznana akcja.",
    selfTarget: "Nie można wybrać siebie.",
    lg: {
      header: "Nie rozpoznano nagłówka sesji. Wklej całą zawartość okna Party Hunt (od linijki „Session data: …”).",
      noplayers: "Nie znaleziono graczy w logu.",
      incomplete: n => `Brak danych gracza ${n}. Wklej log w całości.`,
      badname: n => `Niepoprawny nick w logu: ${n}.`,
      sums: "Sumy graczy nie zgadzają się z podsumowaniem sesji. Log mógł zostać skopiowany niepełny lub zmieniony.",
      duration: "Niepoprawny czas sesji (musi być dodatni i krótszy niż 24 godziny).",
    },
    spotBad: "Podaj nazwę spota (2–60 znaków).",
    huntMin: "W sesji muszą być co najmniej 2 osoby.",
    huntNotTeam: l => `Wszyscy gracze z logu muszą należeć do jednej drużyny w bazie. Nie znaleziono: ${l}.`,
    huntTeams: "Gracze z logu należą do różnych drużyn.",
    huntTime: "Sesja jest zbyt stara (maks. 30 dni) albo z przyszłości.",
    huntDup: "Ta sesja została już zapisana.",
    plogTime: "Log osobisty nie pasuje czasem do sesji party (różnica większa niż 15 minut). Sprawdź, czy to log z tego samego polowania.",
    plogHas: "Do tej sesji dopisano już log osobisty.",
    bonusBad: "Niepoprawne dane bonusów graczy (Prey, Bounty Task).",
    solo: {
      off: "Udostępnianie wyników nie jest jeszcze skonfigurowane na serwerze.",
      keyBad: "Klucz jest nieważny, wygasł albo nick został zweryfikowany na innym urządzeniu. Zweryfikuj nick ponownie.",
      tooMany: n => `Za dużo publicznych sesji (maks. ${n}). Odznacz część i spróbuj ponownie.`,
      tooManySpots: n => `Publiczne sesje mogą dotyczyć najwyżej ${n} różnych spotów.`,
      bad: "Niepoprawne dane sesji.",
    },
    plg: {
      party: "To jest log drużynowy (Party Hunt), a w polu „log osobisty” powinien być log z Hunt Analysera gracza.",
      header: "Log osobisty: nie rozpoznano nagłówka sesji.",
      duration: "Log osobisty: niepoprawny czas sesji (od 1 minuty do 24 godzin).",
      missing: n => `Log osobisty: brakuje pola ${n}.`,
      sums: "Log osobisty: loot minus supplies nie zgadza się z balance.",
      badline: l => `Log osobisty: nie rozpoznano linijki w sekcji potworów: ${l}.`,
    },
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
    notLeader: l => `Only the team leader can manage the team (leader: ${l}).`,
    sessionBad: "The management session has expired or is invalid. Log in again (generate a new code).",
    hasLeader: l => `The team already has a leader (${l}).`,
    notMember: n => `${n}: is not a member of this team.`,
    cantRemoveLeader: "The leader cannot be removed. First transfer leadership or disband the team.",
    tooFew: n => `A team must have at least ${n} players.`,
    teamFull: n => `The team already has the maximum number of players (${n}).`,
    confirmBad: "Type the team name to confirm disbanding.",
    badAction: "Unknown action.",
    selfTarget: "You cannot choose yourself.",
    lg: {
      header: "The session header was not recognised. Paste the whole content of the Party Hunt window (starting from the “Session data: …” line).",
      noplayers: "No players found in the log.",
      incomplete: n => `Missing data for player ${n}. Paste the whole log.`,
      badname: n => `Invalid nickname in the log: ${n}.`,
      sums: "The player totals do not match the session summary. The log may be incomplete or edited.",
      duration: "Invalid session time (must be positive and shorter than 24 hours).",
    },
    spotBad: "Enter the spot name (2–60 characters).",
    huntMin: "A session must have at least 2 players.",
    huntNotTeam: l => `All players from the log must belong to one team in the database. Not found: ${l}.`,
    huntTeams: "The players from the log belong to different teams.",
    huntTime: "The session is too old (max 30 days) or from the future.",
    huntDup: "This session has already been saved.",
    plogTime: "The personal log does not match the party session in time (difference of more than 15 minutes). Check that it is from the same hunt.",
    plogHas: "A personal log has already been added to this session.",
    bonusBad: "Invalid player bonus data (Prey, Bounty Task).",
    solo: {
      off: "Sharing results is not configured on the server yet.",
      keyBad: "The key is invalid, has expired, or the nickname was verified on another device. Verify the nickname again.",
      tooMany: n => `Too many public sessions (max ${n}). Untick some and try again.`,
      tooManySpots: n => `Public sessions can cover at most ${n} different spots.`,
      bad: "Invalid session data.",
    },
    plg: {
      party: "This is a party log (Party Hunt), but the “personal log” field needs a Hunt Analyser log of a player.",
      header: "Personal log: the session header was not recognised.",
      duration: "Personal log: invalid session time (1 minute to 24 hours).",
      missing: n => `Personal log: the field ${n} is missing.`,
      sums: "Personal log: loot minus supplies does not match the balance.",
      badline: l => `Personal log: unrecognised line in the monsters section: ${l}.`,
    },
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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });
    if (request.method === "GET" && url.pathname === "/api/creatures") return creaturesList(ctx);
    if (request.method === "GET" && url.pathname.startsWith("/api/solo/")) return soloGet(url, env, ctx);
    if (request.method !== "POST") return json({ errors: ["Niedozwolona metoda."] }, 405);
    const ROUTES = { "/api/challenge": challenge, "/api/verify": verify, "/api/reclaim/challenge": reclaimChallenge, "/api/reclaim/verify": reclaimVerify, "/api/hunt/add": huntAdd,
      "/api/manage/challenge": manageChallenge, "/api/manage/verify": manageVerify, "/api/manage/status": manageStatus,
      "/api/manage/action": manageAction, "/api/manage/add-challenge": addChallenge, "/api/manage/add-verify": addVerify,
      "/api/solo/challenge": soloChallenge, "/api/solo/verify": soloVerify, "/api/solo/sync": soloSync, "/api/solo/delete": soloDelete, "/api/solo/status": soloStatus };
    if (!ROUTES[url.pathname]) return json({ errors: ["Nie znaleziono."] }, 404);
    if ((+request.headers.get("content-length") || 0) > (url.pathname === "/api/solo/sync" ? 1572864 : url.pathname === "/api/hunt/add" ? 16384 : 4096)) return json({ errors: ["Zbyt duże zapytanie."] }, 413);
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
        if (c) return { name: c.name || "", world: c.world || "", comment: c.comment || "", vocation: c.vocation || "", level: Number(c.level) || 0 };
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
  const idx = ch.chars.findIndex(c => (c.comment || "").replace(/\s+/g, "").toUpperCase().includes(code));
  const found = idx >= 0;
  const data = JSON.stringify({ team: inp.team, world: ch.world, players: ch.names, leader: found ? ch.names[idx] : "" });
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
    if (hit) return { team, nick: hit, world: Array.isArray(v) ? cfg.world : v.world || cfg.world, leader: Array.isArray(v) ? "" : v.leader || "", players: list };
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

// ---------- sesje polowań (Party Hunt): zapis do statystyk ----------
const HUNT_NAME_RE = /^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ' -]{1,28}$/;
function parseHuntLog(text){
  const num = s => { const n = Number(String(s).replace(/[,\s]/g, "")); return Number.isFinite(n) ? n : NaN; };
  const lines = String(text || "").replace(/\r/g, "").split("\n").map(l => l.trim()).filter(Boolean);
  const head = lines.find(l => /^Session data:/i.test(l));
  const m = head && head.match(/From\s+(\d{4})-(\d{2})-(\d{2}),?\s+(\d{1,2}):(\d{2}):(\d{2})\s+to\s+(\d{4})-(\d{2})-(\d{2}),?\s+(\d{1,2}):(\d{2}):(\d{2})/i);
  if (!m) return { error: { code: "header" } };
  const a = m.slice(1, 7).map(Number), b = m.slice(7, 13).map(Number);
  const durationSec = Math.round((Date.UTC(b[0], b[1] - 1, b[2], b[3], b[4], b[5]) - Date.UTC(a[0], a[1] - 1, a[2], a[3], a[4], a[5])) / 1000);
  if (!(durationSec > 0 && durationSec <= 24 * 3600)) return { error: { code: "duration" } };
  const top = {}; let lootType = "", i = 0;
  for (; i < lines.length; i++) {
    const l = lines[i]; let k;
    if (/^Session data:/i.test(l) || /^Session:/i.test(l)) continue;
    if ((k = l.match(/^Loot Type:\s*(.+)$/i))) { lootType = k[1].trim(); continue; }
    if ((k = l.match(/^(Loot|Supplies|Balance):\s*(-?[\d,]+)$/i)) && !(k[1].toLowerCase() in top)) { top[k[1].toLowerCase()] = num(k[2]); continue; }
    break;
  }
  if (!["loot", "supplies", "balance"].every(x => Number.isFinite(top[x]))) return { error: { code: "header" } };
  const players = []; let cur = null;
  for (; i < lines.length; i++) {
    const l = lines[i], k = l.match(/^(Loot|Supplies|Balance|Damage|Healing):\s*(-?[\d,]+)$/i);
    if (k) { if (!cur) return { error: { code: "incomplete", name: "?" } }; cur[k[1].toLowerCase()] = num(k[2]); continue; }
    const name = l.replace(/\s*\((?:Leader)\)\s*$/i, "").trim();
    if (!HUNT_NAME_RE.test(name)) return { error: { code: "badname", name: l.slice(0, 40) } };
    cur = { name, leader: /\(Leader\)\s*$/i.test(l) }; players.push(cur);
  }
  if (!players.length) return { error: { code: "noplayers" } };
  for (const p of players) if (!["loot", "supplies", "balance", "damage", "healing"].every(x => Number.isFinite(p[x]))) return { error: { code: "incomplete", name: p.name } };
  const sum = f => players.reduce((t, p) => t + p[f], 0);
  if (sum("loot") !== top.loot || sum("supplies") !== top.supplies || top.balance !== top.loot - top.supplies || players.some(p => p.balance !== p.loot - p.supplies))
    return { error: { code: "sums" } };
  return { start: a, end: b, durationSec, lootType, loot: top.loot, supplies: top.supplies, balance: top.balance, players };
}


const MY_LINE = /^(Raw XP Gain|XP Gain|Raw XP\/h|XP\/h|Loot|Supplies|Balance|Damage|Damage\/h|Healing|Healing\/h):\s*(-?[\d,]+)$/i;
function parsePersonalLog(text){
  const num = s => { const n = Number(String(s).replace(/[,\s]/g, "")); return Number.isFinite(n) ? n : NaN; };
  const lines = String(text || "").replace(/\r/g, "").split("\n").map(l => l.trim()).filter(Boolean);
  if (lines.some(l => /^Loot Type:/i.test(l))) return { error: { code: "party" } };
  const head = lines.find(l => /^Session data:/i.test(l));
  const m = head && head.match(/From\s+(\d{4})-(\d{2})-(\d{2}),?\s+(\d{1,2}):(\d{2}):(\d{2})\s+to\s+(\d{4})-(\d{2})-(\d{2}),?\s+(\d{1,2}):(\d{2}):(\d{2})/i);
  if (!m) return { error: { code: "header" } };
  const a = m.slice(1, 7).map(Number), b = m.slice(7, 13).map(Number);
  const durationSec = Math.round((Date.UTC(b[0], b[1] - 1, b[2], b[3], b[4], b[5]) - Date.UTC(a[0], a[1] - 1, a[2], a[3], a[4], a[5])) / 1000);
  if (!(durationSec >= 60 && durationSec <= 24 * 3600)) return { error: { code: "duration" } };
  const kv = {}, kills = {}; let mode = "top";
  for (const l of lines) {
    if (/^Killed Monsters:?$/i.test(l)) { mode = "kills"; continue; }
    if (/^Looted Items:?$/i.test(l)) { mode = "items"; continue; }
    if (mode === "top") { const k = l.match(MY_LINE); if (k && !(k[1].toLowerCase() in kv)) kv[k[1].toLowerCase()] = num(k[2]); }
    else if (mode === "kills") {
      const k = l.match(/^(\d[\d,]*)x\s+(.+)$/i);
      if (!k) return { error: { code: "badline", line: l.slice(0, 40) } };
      const name = k[2].trim().toLowerCase(); kills[name] = (kills[name] || 0) + num(k[1]);
    }
  }
  for (const f of ["raw xp gain", "xp gain", "loot", "supplies", "balance", "damage", "healing"])
    if (!Number.isFinite(kv[f])) return { error: { code: "missing", name: f } };
  if (kv.balance !== kv.loot - kv.supplies) return { error: { code: "sums" } };
  return { start: a, end: b, durationSec, rawXp: kv["raw xp gain"], xp: kv["xp gain"], loot: kv.loot, supplies: kv.supplies, balance: kv.balance,
           damage: kv.damage, healing: kv.healing, kills };
}

// bonusy graczy w sesji: Prey (do 3 wpisów: rodzaj + potwór) oraz Bounty Task (z opcją Elite)
const BONUS_TYPES = ["damage", "defense", "xp", "loot"];
const MON_RE = /^[\p{L}][\p{L}\p{N} '’.-]{1,39}$/u;
function cleanBonuses(raw, players) {
  if (raw == null || raw === "") return { value: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { err: true };
  const out = {};
  for (const [name, v] of Object.entries(raw)) {
    const pl = players.find(x => x.toLowerCase() === String(name).toLowerCase());
    if (!pl || !v || typeof v !== "object") return { err: true };
    const prey = Array.isArray(v.prey) ? v.prey : [];
    if (prey.length > 3) return { err: true };
    const cp = [];
    for (const e of prey) {
      const type = String(e && e.type), mon = norm(e && e.monster).toLowerCase();
      if (!BONUS_TYPES.includes(type) || !MON_RE.test(mon)) return { err: true };
      cp.push({ type, monster: mon });
    }
    const entry = {};
    if (cp.length) entry.prey = cp;
    if (v.bounty === true) entry.bounty = true;                       // Bounty Task
    if (entry.bounty && v.elite === true) entry.elite = true;         // Elite Bounty Task (tylko razem z Bounty Task)
    if (Object.keys(entry).length) out[pl] = entry;
  }
  return { value: Object.keys(out).length ? out : null };
}
const SPOT_RE = /^[\p{L}\p{N}][\p{L}\p{N} '’.,()\/&+-]{1,59}$/u;

// czas lokalny Warszawy (jak w logu z gry) -> ISO UTC
function tzOffsetMs(utcMs, tz) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(utcMs));
  const g = t => +parts.find(x => x.type === t).value;
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(utcMs / 1000) * 1000;
}
function warsawToUtcIso(p) {
  const local = Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4], p[5]);
  let guess = local;
  for (let k = 0; k < 3; k++) guess = local - tzOffsetMs(guess, "Europe/Warsaw");
  return new Date(guess).toISOString().replace(".000Z", "Z");
}
async function huntId(team, start, end, loot, supplies) {
  const d = await crypto.subtle.digest("SHA-256", enc([team.toLowerCase(), start, end, loot, supplies].join("|")));
  return [...new Uint8Array(d)].slice(0, 8).map(x => x.toString(16).padStart(2, "0")).join("");
}
async function loadHunts(env) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/contents/data/hunts.json?ref=${BRANCH}`, {
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github.raw+json", "User-Agent": UA, "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (r.status === 404) return { sessions: [] };
  if (!r.ok) throw new Error("hunts " + r.status);
  return JSON.parse(await r.text());
}

async function huntAdd(b, env, request) {
  const m = pickMsg(b);
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json({ errors: [m.bot] }, 403);

  const p = parseHuntLog(b.log);
  if (p.error) {
    const e = p.error, f = m.lg[e.code];
    return json({ errors: [typeof f === "function" ? f(e.name) : f] }, 400);
  }
  const spot = norm(b.spot);
  if (!SPOT_RE.test(spot)) return json({ errors: [m.spotBad] }, 400);
  if (p.players.length < 2) return json({ errors: [m.huntMin] }, 400);

  // wszyscy gracze z logu muszą należeć do jednej drużyny z bazy
  const cfg = await loadConfig(env);
  const found = p.players.map(pl => findInConfig(cfg, pl.name));
  const missing = p.players.filter((_, i) => !found[i]).map(pl => pl.name);
  if (missing.length) return json({ errors: [m.huntNotTeam(missing.join(", "))] }, 422);
  if (new Set(found.map(f => f.team)).size > 1) return json({ errors: [m.huntTeams] }, 422);
  const { team, world } = found[0];

  const start = warsawToUtcIso(p.start), end = warsawToUtcIso(p.end), now = Date.now();
  if (Date.parse(end) > now + 24 * 3600e3 || Date.parse(end) < now - 30 * 24 * 3600e3) return json({ errors: [m.huntTime] }, 422);

  // opcjonalny log osobisty (Raw XP i zabite potwory) osoby, która robi loot split; bez nicku, wspólny dla całej sesji
  let personal = null;
  const pText = typeof b.personal === "string" ? b.personal.trim() : "";
  if (pText) {
    const pp = parsePersonalLog(pText);
    if (pp.error) { const e = pp.error, f = m.plg[e.code]; return json({ errors: [typeof f === "function" ? f(e.name || e.line) : f] }, 400); }
    const near = (a, c) => Math.abs(Date.parse(warsawToUtcIso(a)) - Date.parse(c)) <= 15 * 60e3;
    if (!near(pp.start, start) || !near(pp.end, end)) return json({ errors: [m.plogTime] }, 422);
    personal = { rawXp: pp.rawXp, xp: pp.xp, kills: pp.kills, killsTotal: Object.values(pp.kills).reduce((x, y) => x + y, 0) };
  }

  const bon = cleanBonuses(b.bonuses, found.map(f => f.nick));
  if (bon.err) return json({ errors: [m.bonusBad] }, 400);
  let bonuses = bon.value;

  const id = await huntId(team, start, end, p.loot, p.supplies);
  const existing = (await loadHunts(env)).sessions || [];
  const ex = existing.find(x => x.id === id);
  let merge = false;
  if (ex) {
    // ta sama sesja: dopisujemy tylko to, czego jeszcze nie ma (log osobisty, bonusy graczy)
    if (ex.personal) personal = null;
    if (ex.bonuses) bonuses = null;
    if (!personal && !bonuses) return json({ errors: [pText && ex.personal ? m.plogHas : m.huntDup] }, 409);
    merge = true;
  }

  const session = {
    id, team, world, spot, start, end, durationSec: p.durationSec, lootType: p.lootType,
    loot: p.loot, supplies: p.supplies, balance: p.balance,
    players: p.players.map((pl, i) => ({ name: found[i].nick, leader: pl.leader, loot: pl.loot, supplies: pl.supplies, balance: pl.balance, damage: pl.damage, healing: pl.healing })),
  };
  if (personal) session.personal = personal;
  if (bonuses) session.bonuses = bonuses;
  if (merge) session.merge = true;
  await createIssue(env, `[HUNT] ${team} – ${spot}`, "Sesja polowania zweryfikowana przez Workera.\n\n```json\n" + JSON.stringify(session) + "\n```");
  return json({ ok: true, team, world, spot, merged: merge });
}

// ---------- zarządzanie drużyną (tylko lider) ----------
const SESSION_TTL_MS = 30 * 24 * 3600e3;   // jak długo lider zostaje zalogowany w przeglądarce po jednej weryfikacji kodem
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uDecode = str => Uint8Array.from(atob(str.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
async function hmacKey(secret, usage) {
  return crypto.subtle.importKey("raw", enc(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}
async function signSession(secret, nick) {
  const payload = b64u(enc(JSON.stringify({ n: nick, e: Date.now() + SESSION_TTL_MS })));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), enc("mgmt|" + payload)));
  return payload + "." + b64u(sig);
}
async function readSession(secret, token) {
  try {
    if (!secret || typeof token !== "string") return null;
    const [payload, sig] = token.split(".");
    if (!payload || !sig) return null;
    if (!(await crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), b64uDecode(sig), enc("mgmt|" + payload)))) return null;
    const d = JSON.parse(new TextDecoder().decode(b64uDecode(payload)));
    return d && typeof d.n === "string" && d.e > Date.now() ? d : null;
  } catch { return null; }
}
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const MIN_TEAM_SIZE = MIN_TEAM, MAX_TEAM_SIZE = MAX_TEAM;

// zalogowany użytkownik: token musi być ważny, a nick nadal w drużynie (zmiana lidera lub usunięcie z drużyny unieważnia uprawnienia)
async function authSession(b, env, m) {
  const sess = await readSession(env.CODE_SECRET, b.token);
  if (!sess) return { err: json({ errors: [m.sessionBad] }, 401) };
  const cfg = await loadConfig(env);
  const f = findInConfig(cfg, sess.n);
  if (!f) return { err: json({ errors: [m.sessionBad] }, 401) };
  return { cfg, f, isLeader: !!f.leader && eq(f.leader, f.nick) };
}
const teamView = f => ({ nick: f.nick, team: f.team, world: f.world, leader: f.leader, players: f.players });

async function manageChallenge(b, env, request) {
  const m = pickMsg(b);
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json({ errors: [m.bot] }, 403);
  const nick = norm(b.nick);
  if (!NICK_RE.test(nick)) return json({ errors: [m.badNick(nick)] }, 400);
  const f = findInConfig(await loadConfig(env), nick);
  if (!f) return json({ errors: [m.notInTeam(nick)] }, 404);
  if (f.leader && !eq(f.leader, f.nick)) return json({ errors: [m.notLeader(f.leader)] }, 403);
  const t = Date.now();
  const code = await makeCode(env.CODE_SECRET, "manage", f.team, [f.nick], t, "MG-");
  return json({ code, t, expiresAt: t + CODE_TTL_MS, nick: f.nick, team: f.team, world: f.world, leader: f.leader });
}

async function manageVerify(b, env, request) {
  const m = pickMsg(b);
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json({ errors: [m.bot] }, 403);
  const nick = norm(b.nick);
  if (!NICK_RE.test(nick)) return json({ errors: [m.badNick(nick)] }, 400);
  const t = Number(b.t), now = Date.now();
  if (!Number.isFinite(t) || t > now + 60e3 || now - t > CODE_TTL_MS) return json({ errors: [m.expired] }, 400);
  const f = findInConfig(await loadConfig(env), nick);
  if (!f) return json({ errors: [m.notInTeam(nick)] }, 404);
  if (f.leader && !eq(f.leader, f.nick)) return json({ errors: [m.notLeader(f.leader)] }, 403);
  const code = await makeCode(env.CODE_SECRET, "manage", f.team, [f.nick], t, "MG-");
  const c = await lookupCharacter(f.nick, env);
  if (c.error) return c.transient ? json({ errors: [m.tempDown] }, 503) : json({ errors: [m.charFail(f.nick, c.error)] }, 422);
  if (!c.name) return json({ errors: [m.notFound(f.nick)] }, 422);
  if (!eq(c.name, f.nick) || !(c.comment || "").replace(/\s+/g, "").toUpperCase().includes(code)) return json({ errors: [m.noCode] }, 422);
  return json({ ok: true, token: await signSession(env.CODE_SECRET, f.nick), expiresAt: Date.now() + SESSION_TTL_MS, ...teamView(f) });
}

async function manageStatus(b, env) {
  const m = pickMsg(b);
  const a = await authSession(b, env, m);
  if (a.err) return a.err;
  return json({ ok: true, isLeader: a.isLeader, ...teamView(a.f) });
}

async function manageAction(b, env) {
  const m = pickMsg(b);
  const a = await authSession(b, env, m);
  if (a.err) return a.err;
  const { cfg, f, isLeader } = a, action = String(b.action || "");
  const body = { action, team: f.team, actor: f.nick };
  const target = norm(b.target);
  const member = () => f.players.find(n => eq(n, target));

  if (action === "claim") {
    if (f.leader) return json({ errors: [m.hasLeader(f.leader)] }, 409);
  } else {
    if (!f.leader) return json({ errors: [m.notLeader("–")] }, 403);
    if (!isLeader) return json({ errors: [m.notLeader(f.leader)] }, 403);
    if (action === "rename") {
      const name = norm(b.name);
      if (!TEAM_RE.test(name)) return json({ errors: [m.team] }, 400);
      const taken = Object.keys(cfg.groups).some(g => eq(g, name) && !eq(g, f.team));
      if (taken) return json({ errors: [m.teamExists(name)] }, 409);
      body.name = name;
    } else if (action === "remove") {
      const mem = member();
      if (!mem) return json({ errors: [m.notMember(target)] }, 404);
      if (eq(mem, f.leader)) return json({ errors: [m.cantRemoveLeader] }, 400);
      if (f.players.length - 1 < MIN_TEAM_SIZE) return json({ errors: [m.tooFew(MIN_TEAM_SIZE)] }, 400);
      body.target = mem;
    } else if (action === "transfer") {
      const mem = member();
      if (!mem) return json({ errors: [m.notMember(target)] }, 404);
      if (eq(mem, f.nick)) return json({ errors: [m.selfTarget] }, 400);
      body.target = mem;
    } else if (action === "disband") {
      if (!eq(norm(b.confirm), f.team)) return json({ errors: [m.confirmBad] }, 400);
    } else return json({ errors: [m.badAction] }, 400);
  }
  await createIssue(env, `[MANAGE] ${action} – ${f.team}`, "Zmiana w drużynie zgłoszona przez lidera (sesja zarządzania).\n\n```json\n" + JSON.stringify(body) + "\n```");
  return json({ ok: true, action });
}

// dodawanie członka: nowa postać musi potwierdzić się kodem w swoim komentarzu (nikt nie zajmie cudzego nicku)
async function addCheck(b, env, m) {
  const a = await authSession(b, env, m);
  if (a.err) return { err: a.err };
  if (!a.f.leader || !a.isLeader) return { err: json({ errors: [m.notLeader(a.f.leader || "–")] }, 403) };
  if (a.f.players.length >= MAX_TEAM_SIZE) return { err: json({ errors: [m.teamFull(MAX_TEAM_SIZE)] }, 400) };
  const nick = norm(b.nick);
  if (!NICK_RE.test(nick)) return { err: json({ errors: [m.badNick(nick)] }, 400) };
  const taken = findInConfig(a.cfg, nick);
  if (taken) return { err: json({ errors: [m.inDb(nick)] }, 409) };
  return { ...a, nick };
}
async function addChallenge(b, env) {
  const m = pickMsg(b);
  const a = await addCheck(b, env, m);
  if (a.err) return a.err;
  const c = await lookupCharacter(a.nick, env);
  if (c.error) return c.transient ? json({ errors: [m.tempDown] }, 503) : json({ errors: [m.charFail(a.nick, c.error)] }, 422);
  if (!c.name) return json({ errors: [m.notFound(a.nick)] }, 422);
  if (!eq(c.world, a.f.world)) return json({ errors: [m.wrongWorld(c.name, c.world, a.f.world)] }, 422);
  const t = Date.now();
  const code = await makeCode(env.CODE_SECRET, "add|" + a.f.nick, a.f.team, [c.name], t, "AD-");
  return json({ code, t, expiresAt: t + CODE_TTL_MS, nick: c.name });
}
async function addVerify(b, env) {
  const m = pickMsg(b);
  const a = await addCheck(b, env, m);
  if (a.err) return a.err;
  const t = Number(b.t), now = Date.now();
  if (!Number.isFinite(t) || t > now + 60e3 || now - t > CODE_TTL_MS) return json({ errors: [m.expired] }, 400);
  const c = await lookupCharacter(a.nick, env);
  if (c.error) return c.transient ? json({ errors: [m.tempDown] }, 503) : json({ errors: [m.charFail(a.nick, c.error)] }, 422);
  if (!c.name) return json({ errors: [m.notFound(a.nick)] }, 422);
  if (!eq(c.world, a.f.world)) return json({ errors: [m.wrongWorld(c.name, c.world, a.f.world)] }, 422);
  const code = await makeCode(env.CODE_SECRET, "add|" + a.f.nick, a.f.team, [c.name], t, "AD-");
  if (!(c.comment || "").replace(/\s+/g, "").toUpperCase().includes(code)) return json({ errors: [m.noCode] }, 422);
  await createIssue(env, `[MANAGE] add – ${a.f.team}`, "Dodanie członka (potwierdzone kodem w komentarzu nowej postaci).\n\n```json\n" +
    JSON.stringify({ action: "add", team: a.f.team, actor: a.f.nick, target: c.name }) + "\n```");
  return json({ ok: true, nick: c.name });
}

// ---------- lista potworów (podpowiedzi i ikony w formularzu bonusów) ----------
// TibiaData pobiera ją z biblioteki tibia.com; Worker przechowuje odpowiedź w pamięci podręcznej na dobę, więc odwiedzający nie obciążają API
async function creaturesList(ctx) {
  const cache = caches.default, key = new Request("https://cache.internal/creatures-v1");
  const hit = await cache.match(key);
  if (hit) return hit;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch("https://api.tibiadata.com/v5/creatures", { headers: { "User-Agent": UA, Accept: "application/json" } });
      if (r.ok) {
        const d = await r.json();
        const list = ((d.creatures && d.creatures.creature_list) || []).filter(x => x && x.name && x.race)
          .map(x => [String(x.name), String(x.race).toLowerCase(), String(x.image_url || "")]);
        if (list.length > 100) {
          const res = new Response(JSON.stringify({ creatures: list }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=86400" } });
          ctx.waitUntil(cache.put(key, res.clone()));
          return res;
        }
      }
    } catch { /* kolejna próba */ }
    await new Promise(r => setTimeout(r, 400 * (i + 1)));
  }
  return json({ errors: ["Lista potworów jest chwilowo niedostępna."] }, 503);
}

// ---------- Solo Hunts: wyniki indywidualne graczy (Cloudflare KV, klucz gracza) ----------
// Klucze KV:  u:<nick>          profil gracza (skrót klucza, świat, profesja, level, lista spotów)
//             sp:<spot>:<nick>  publiczne sesje gracza na danym spocie; w metadanych zagregowane wyniki (odczyt listy bez osobnych odczytów)
const SOLO_MAX_SESSIONS = 1500, SOLO_MAX_SPOTS = 20, SOLO_IDLE_MS = 180 * 24 * 3600e3, SOLO_REC_MIN_SEC = 20 * 60;
const soloNickKey = n => encodeURIComponent(String(n).toLowerCase());
const soloSlug = n => String(n).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60);
const randKey = () => b64u(crypto.getRandomValues(new Uint8Array(32)));
async function sha256Hex(str) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc(str)))].map(x => x.toString(16).padStart(2, "0")).join(""); }
const safeEqual = (a, b) => a.length === b.length && [...a].reduce((t, ch, i) => t | (ch.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;

async function soloWipe(env, prof) {   // usuwa publiczne sesje gracza (nie profil)
  for (const slug of prof.spots || []) await env.SOLO.delete(`sp:${slug}:${soloNickKey(prof.nick)}`);
}
async function soloAuth(b, env, m) {
  if (!env.SOLO) return { err: json({ errors: [m.solo.off] }, 503) };
  const nick = norm(b.nick);
  if (!NICK_RE.test(nick) || typeof b.key !== "string" || b.key.length < 20 || b.key.length > 80) return { err: json({ errors: [m.solo.keyBad] }, 401) };
  const prof = await env.SOLO.get("u:" + soloNickKey(nick), "json");
  if (!prof || !safeEqual(prof.kh || "", await sha256Hex(b.key)) || Date.now() - (prof.synced || prof.created) > SOLO_IDLE_MS)
    return { err: json({ errors: [m.solo.keyBad] }, 401) };
  return { prof };
}

async function soloChallenge(b, env, request) {
  const m = pickMsg(b);
  if (!env.SOLO) return json({ errors: [m.solo.off] }, 503);
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json({ errors: [m.bot] }, 403);
  const nick = norm(b.nick);
  if (!NICK_RE.test(nick)) return json({ errors: [m.badNick(nick)] }, 400);
  const c = await lookupCharacter(nick, env);
  if (c.error) return c.transient ? json({ errors: [m.tempDown] }, 503) : json({ errors: [m.charFail(nick, c.error)] }, 422);
  if (!c.name) return json({ errors: [m.notFound(nick)] }, 404);
  const t = Date.now();
  const code = await makeCode(env.CODE_SECRET, "solo", "", [c.name], t, "SO-");
  return json({ code, t, expiresAt: t + CODE_TTL_MS, nick: c.name, world: c.world });
}

async function soloVerify(b, env, request) {
  const m = pickMsg(b);
  if (!env.SOLO) return json({ errors: [m.solo.off] }, 503);
  if (!(await turnstileOk(b.turnstileToken, env, request))) return json({ errors: [m.bot] }, 403);
  const nick = norm(b.nick);
  if (!NICK_RE.test(nick)) return json({ errors: [m.badNick(nick)] }, 400);
  const t = Number(b.t), now = Date.now();
  if (!Number.isFinite(t) || t > now + 60e3 || now - t > CODE_TTL_MS) return json({ errors: [m.expired] }, 400);
  const c = await lookupCharacter(nick, env);
  if (c.error) return c.transient ? json({ errors: [m.tempDown] }, 503) : json({ errors: [m.charFail(nick, c.error)] }, 422);
  if (!c.name) return json({ errors: [m.notFound(nick)] }, 404);
  const code = await makeCode(env.CODE_SECRET, "solo", "", [c.name], t, "SO-");
  if (!(c.comment || "").replace(/\s+/g, "").toUpperCase().includes(code)) return json({ errors: [m.noCode] }, 422);
  // weryfikacja kodem = przejęcie nicku: poprzedni klucz przestaje działać, a dotychczasowe publiczne sesje są usuwane
  const lk = "u:" + soloNickKey(c.name), old = await env.SOLO.get(lk, "json");
  let wiped = false;
  if (old) { await soloWipe(env, old); wiped = (old.count || 0) > 0; }
  const key = randKey();
  await env.SOLO.put(lk, JSON.stringify({ nick: c.name, world: c.world, vocation: c.vocation || "", level: c.level || 0, kh: await sha256Hex(key), created: now, synced: 0, count: 0, spots: [] }));
  return json({ ok: true, key, nick: c.name, world: c.world, vocation: c.vocation || "", level: c.level || 0, wiped });
}

// walidacja jednej sesji z przeglądarki; zwracamy tylko to, co trafia do publicznych statystyk
function cleanSoloSession(x, nowMs) {
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!x || typeof x !== "object" || typeof x.id !== "string" || x.id.length > 90) return null;
  const spot = norm(x.spot);
  if (!SPOT_RE.test(spot) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(String(x.start))) return null;
  const a = String(x.start).split(/[-T:]/).map(Number);
  if (a[1] < 1 || a[1] > 12 || a[2] < 1 || a[2] > 31 || a[3] > 23 || a[4] > 59 || a[5] > 59) return null;
  const startMs = Date.parse(warsawToUtcIso(a));
  if (!(startMs < nowMs + 36 * 3600e3) || !(startMs > Date.UTC(2016, 0, 1))) return null;
  if (!int(x.durationSec, 60, 86400) || !int(x.rawXp, 0, 1e11) || !int(x.killsTotal, 0, 2e6) || !int(x.balance, -1e11, 1e11)) return null;
  const hrs = x.durationSec / 3600;
  if (x.rawXp / hrs > 1e9 || x.killsTotal / hrs > 30000) return null;   // wartości nierealne
  const out = { id: x.id, spot, start: String(x.start), durationSec: x.durationSec, rawXp: x.rawXp, killsTotal: x.killsTotal, balance: x.balance };
  if (int(x.level, 1, 5000)) out.level = x.level;   // level postaci w chwili sesji (opcjonalny; niepoprawny jest pomijany, sesja zostaje)
  if (x.bonuses && typeof x.bonuses === "object") { const bon = cleanBonuses({ me: x.bonuses }, ["me"]); if (bon.err) return null; if (bon.value && bon.value.me) out.bonuses = bon.value.me; }
  return out;
}

async function soloSync(b, env) {
  const m = pickMsg(b);
  const a = await soloAuth(b, env, m);
  if (a.err) return a.err;
  const prof = a.prof, list = Array.isArray(b.sessions) ? b.sessions : null;
  if (!list) return json({ errors: [m.solo.bad] }, 400);
  if (list.length > SOLO_MAX_SESSIONS) return json({ errors: [m.solo.tooMany(SOLO_MAX_SESSIONS)] }, 413);
  const now = Date.now(), seen = new Set(), groups = new Map(); let skipped = 0;
  for (const x of list) {
    const s = cleanSoloSession(x, now);
    if (!s || seen.has(s.id)) { skipped++; continue; }
    seen.add(s.id);
    const slug = soloSlug(s.spot); if (!slug) { skipped++; continue; }
    if (!groups.has(slug)) groups.set(slug, []);
    groups.get(slug).push(s);
  }
  if (groups.size > SOLO_MAX_SPOTS) return json({ errors: [m.solo.tooManySpots(SOLO_MAX_SPOTS)] }, 413);

  // odświeżenie świata, profesji i levelu (jeśli API Tibii odpowie; błąd nie przerywa synchronizacji)
  if (!prof.refreshed || now - prof.refreshed > 12 * 3600e3) {
    try { const c = await lookupCharacter(prof.nick, env); if (c && !c.error && c.name && eq(c.name, prof.nick)) { prof.world = c.world || prof.world; prof.vocation = c.vocation || prof.vocation; prof.level = c.level || prof.level; prof.refreshed = now; } } catch { /* zostają stare dane */ }
  }

  const nk = soloNickKey(prof.nick), oldFp = prof.fp || {}, newFp = {};   // odcisk zawartości spota: niezmienionych spotów nie zapisujemy ponownie (oszczędza zapisy KV)
  for (const [slug, sess] of groups) {
    sess.sort((p, q) => q.start.localeCompare(p.start));
    const sec = sess.reduce((t, s) => t + s.durationSec, 0), hrs = sec / 3600, cnt = {};
    sess.forEach(s => { cnt[s.spot] = (cnt[s.spot] || 0) + 1; });
    const name = Object.entries(cnt).sort((p, q) => q[1] - p[1])[0][0];
    let best = 0, bt = "", bl = 0;
    sess.forEach(s => { if (s.durationSec >= SOLO_REC_MIN_SEC) { const v = s.rawXp / (s.durationSec / 3600); if (v > best) { best = v; bt = s.start; bl = s.level || 0; } } });
    const ll = (sess.find(s => s.level) || {}).level || 0;   // level z najnowszej sesji na tym spocie (sesje są posortowane od najnowszej)
    // ile sesji gracza na tym spocie miało Bounty Task, Elite i Prey (osobno dla każdego rodzaju): pokazujemy to w tabeli bez pobierania sesji
    const bb = sess.filter(x => x.bonuses && x.bonuses.bounty).length, be = sess.filter(x => x.bonuses && x.bonuses.elite).length, py = {};
    const PYK = { damage: "d", defense: "f", xp: "x", loot: "l" };
    sess.forEach(x => new Set(((x.bonuses && x.bonuses.prey) || []).map(q => q.type)).forEach(ty => { const k = PYK[ty]; if (k) py[k] = (py[k] || 0) + 1; }));
    const meta = { n: prof.nick, w: prof.world, v: prof.vocation, l: prof.level, sp: name, ns: sess.length, best: Math.round(best), bt, bl, ll,
      avg: Math.round(sess.reduce((t, s) => t + s.rawXp, 0) / hrs), kh: Math.round(sess.reduce((t, s) => t + s.killsTotal, 0) / hrs),
      bh: Math.round(sess.reduce((t, s) => t + s.balance, 0) / hrs), bb, be, py, la: sess[0].start, hr: Math.round(hrs * 100) / 100 };
    const val = JSON.stringify({ nick: prof.nick, spot: name, sessions: sess }), fp = await sha256Hex(val + JSON.stringify(meta));
    newFp[slug] = fp;
    if (oldFp[slug] !== fp || !(prof.spots || []).includes(slug)) await env.SOLO.put(`sp:${slug}:${nk}`, val, { metadata: meta });
  }
  for (const slug of prof.spots || []) if (!groups.has(slug)) await env.SOLO.delete(`sp:${slug}:${nk}`);
  prof.spots = [...groups.keys()]; prof.fp = newFp; prof.count = seen.size; prof.synced = now;
  await env.SOLO.put("u:" + nk, JSON.stringify(prof));
  return json({ ok: true, count: prof.count, spots: prof.spots.length, skipped });
}

async function soloStatus(b, env) {
  const m = pickMsg(b), a = await soloAuth(b, env, m);
  if (a.err) return a.err;
  const p = a.prof;
  return json({ ok: true, nick: p.nick, world: p.world, vocation: p.vocation, level: p.level, count: p.count || 0, spots: (p.spots || []).length, synced: p.synced || 0 });
}

async function soloDelete(b, env) {
  const m = pickMsg(b), a = await soloAuth(b, env, m);
  if (a.err) return a.err;
  await soloWipe(env, a.prof);
  await env.SOLO.delete("u:" + soloNickKey(a.prof.nick));
  return json({ ok: true });
}

// publiczny odczyt (bez logowania): lista spotów, wyniki graczy na spocie, sesje gracza na spocie
async function soloList(env, prefix) {
  const out = []; let cursor;
  for (let i = 0; i < 5; i++) {   // do 5000 kluczy
    const r = await env.SOLO.list({ prefix, cursor });
    out.push(...r.keys);
    if (r.list_complete) break;
    cursor = r.cursor;
  }
  return out;
}
async function soloGet(url, env, ctx) {
  if (!env.SOLO) return new Response(JSON.stringify({ errors: ["off"] }), { status: 503, headers: { "content-type": "application/json; charset=utf-8" } });
  // odczyty są publiczne i wspólne dla wszystkich, więc przechowujemy je w pamięci podręcznej Cloudflare (oszczędza operacje listowania w KV)
  const cache = caches.default, ck = new Request(url.toString());
  const hit = await cache.match(ck);
  if (hit) return hit;
  const res = await soloGetFresh(url, env);
  if (res.status === 200) ctx.waitUntil(cache.put(ck, res.clone()));
  return res;
}
async function soloGetFresh(url, env) {
  const headers = { "cache-control": "public, max-age=120" };
  const reply = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", ...(status === 200 ? headers : {}) } });
  if (!env.SOLO) return reply({ errors: ["off"] }, 503);
  const slug = soloSlug(url.searchParams.get("slug") || "");
  if (url.pathname === "/api/solo/spots") {
    const spots = new Map();
    for (const k of await soloList(env, "sp:")) {
      const sl = k.name.split(":")[1], md = k.metadata || {};
      const e = spots.get(sl) || { slug: sl, name: md.sp || sl, players: 0, sessions: 0 };
      e.players++; e.sessions += md.ns || 0; spots.set(sl, e);
    }
    return reply({ spots: [...spots.values()].sort((p, q) => q.players - p.players || q.sessions - p.sessions || p.name.localeCompare(q.name)) });
  }
  if (url.pathname === "/api/solo/spot" && slug) {
    const rows = (await soloList(env, `sp:${slug}:`)).map(k => k.metadata).filter(Boolean)
      .map(md => ({ nick: md.n, world: md.w, vocation: md.v, level: md.ll || md.l, bestLevel: md.bl || 0, spot: md.sp, sessions: md.ns, best: md.best, bestAt: md.bt, avg: md.avg, killsH: md.kh, balanceH: md.bh, bounty: md.bb || 0, elite: md.be || 0, prey: md.py || {}, last: md.la, hours: md.hr }));
    return reply({ slug, name: (rows[0] && rows[0].spot) || slug, rows });
  }
  if (url.pathname === "/api/solo/sessions" && slug) {
    const nick = norm(url.searchParams.get("nick") || "");
    if (!NICK_RE.test(nick)) return reply({ errors: ["bad nick"] }, 400);
    const d = await env.SOLO.get(`sp:${slug}:${soloNickKey(nick)}`, "json");
    return d ? reply({ nick: d.nick, spot: d.spot, sessions: d.sessions.slice(0, 300) }) : reply({ errors: ["not found"] }, 404);
  }
  return reply({ errors: ["not found"] }, 404);
}
