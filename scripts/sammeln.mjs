/**
 * Bayazit Fußball-Ergebnisse – Daten-Sammler
 *
 * Läuft automatisch über GitHub Actions (siehe .github/workflows/ergebnisse.yml).
 * Holt die Ergebnisse und die Details (Ereignisse, Aufstellung, Statistik, Noten)
 * und speichert alles dauerhaft im Ordner data/.
 *
 * Datenquelle: API-Football – über deinen Cloudflare-Worker (der kennt den Schlüssel).
 * Alternativ: GitHub-Secret API_FOOTBALL_KEY (dann direkt bei API-Football).
 *
 * Sparsam: Gratis-Plan = 100 Abrufe pro Tag und ca. 10 pro Minute.
 * Im Gratis-Plan liefert 1 Abruf die Details von 1 Spiel, im Pro-Plan von 20 Spielen.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const TZ = "Europe/Berlin";

const WORKER = (process.env.WORKER_URL || "https://fussball-live.bayazit-tekin.workers.dev").replace(/\/+$/, "");
const KEY = process.env.API_FOOTBALL_KEY || "";
const DIRECT = "https://v3.football.api-sports.io";

const RESERVE = Number(process.env.RESERVE || 4);          // so viele Abrufe pro Tag immer übrig lassen
const MAX_RUN = Number(process.env.MAX_RUN || 0);          // 0 = automatisch
const PAUSE_MS = Number(process.env.PAUSE_MS || 8000);     // Pause zwischen Abrufen
const DRY = process.env.DRY === "1";
const MODE = process.env.MODE || "alles";                  // "listen" = nur Ergebnisse (schnell), "alles" = auch Details
const MAX_MIN = Number(process.env.MAX_MIN || 20);         // nach so vielen Minuten sauber aufhören und speichern
const START = Date.now();
const zeitUm = () => Date.now() - START > MAX_MIN * 60e3;

/* ---------------- Ligen (gleich wie früher auf der Live-Seite) ---------------- */
const GERMANY_TOP = [78, 79, 80, 81, 82];                  // Bundesliga, 2. Liga, 3. Liga, DFB-Pokal, Frauen-Bundesliga
const LEAGUES = {
  "World": [2, 3, 848, 531, 15, 1, 4, 5, 32, 960, 10],
  "England": [39, 40, 41, 45, 48],
  "Spain": [140, 141, 143],
  "Italy": [135, 136, 137],
  "France": [61, 62, 66],
  "Turkey": [203, 204, 206],
  "Netherlands": [88, 89, 90],
  "Portugal": [94, 95, 96],
  "Austria": [218, 219, 220],
  "Switzerland": [207, 208, 209],
  "Belgium": [144, 145],
  "Scotland": [179, 180, 181],
  "Greece": [197, 198],
  "Denmark": [119, 120],
  "Poland": [106, 107],
  "Czech-Republic": [345, 346],
  "Croatia": [210, 211],
  "Sweden": [113, 114],
  "Norway": [103, 104],
  "Brazil": [71, 72],
  "Argentina": [128, 129],
  "USA": [253, 255],
  "Mexico": [262, 263],
  "Saudi-Arabia": [307, 308],
  "Japan": [98, 99]
};
const COUNTRY_ORDER = ["Germany", ...Object.keys(LEAGUES)];
const LEAGUE_COUNTRY = new Map();
for (const [c, ids] of Object.entries(LEAGUES)) ids.forEach(id => LEAGUE_COUNTRY.set(id, c));
GERMANY_TOP.forEach(id => LEAGUE_COUNTRY.set(id, "Germany"));

const LIVE = new Set(["1H", "HT", "2H", "ET", "BT", "P", "SUSP", "INT", "LIVE"]);
const DONE = new Set(["FT", "AET", "PEN"]);
const DONE_NODETAIL = new Set(["AWD", "WO"]);
const DEAD = new Set(["CANC", "ABD", "PST"]);

function countryOf(l) { return LEAGUE_COUNTRY.get(l.id) || (l.country === "Türkiye" ? "Turkey" : l.country); }
function germanTier(n) {
  n = String(n || "");
  if (/U19|U17|U21|Junioren|Youth|Jugend/i.test(n)) return 60;
  if (/Frauen|Women|Femin/i.test(n)) return 50;
  if (/^Regionalliga/i.test(n)) return 20;
  if (/^Oberliga/i.test(n)) return 30;
  if (/Pokal|Cup/i.test(n)) return 40;
  return 45;
}
function leagueRank(l) {
  const c = countryOf(l);
  let ci = COUNTRY_ORDER.indexOf(c); if (ci < 0) ci = 900;
  const arr = c === "Germany" ? GERMANY_TOP : (LEAGUES[c] || []);
  let li = arr.indexOf(l.id);
  if (li < 0) li = c === "Germany" ? germanTier(l.name) : 80;
  return ci * 100 + li;
}
function wanted(f) { return LEAGUE_COUNTRY.has(f.league.id) || f.league.country === "Germany"; }

/* ---------------- Hilfen ---------------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
function ymd(d) { return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d); }
function addDays(s, n) { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n, 12)).toISOString().slice(0, 10); }
function readJSON(p, d) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } }
function writeJSON(p, obj) {
  if (DRY) return;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj));
}
const dayFile = d => path.join(DATA, "tage", d + ".json");
const matchFile = (id, date) => path.join(DATA, "spiele", date.slice(0, 7), id + ".json");
const LOGLINES = [];
const log = (...a) => { const s = a.join(" "); LOGLINES.push(s); console.log(s); };

/* ---------------- Abruf ---------------- */
let calls = 0, lastCall = 0, budget = 0, stopped = "";
let abgelehnt = 0;
async function api(endpoint, params, { free = false } = {}) {
  if (!free && calls >= budget) { stopped = "Tagesbudget für diesen Lauf aufgebraucht"; return null; }
  const base = new URLSearchParams(params).toString();
  const WARTEN = (process.env.WARTEN || "9000,14000,22000,35000,61000").split(",").map(Number);
  for (let attempt = 0; attempt <= WARTEN.length; attempt++) {
    if (zeitUm()) { stopped = "Zeitlimit des Laufs erreicht"; return null; }
    const wait = lastCall + PAUSE_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    // _t verhindert, dass der Worker eine gemerkte Fehlermeldung zurückgibt (wird nicht an API-Football weitergereicht)
    const url = KEY ? `${DIRECT}/${endpoint}?${base}` : `${WORKER}/${endpoint}?${base}&_t=${Date.now()}`;
    let j;
    try {
      const r = await fetch(url, { headers: KEY ? { "x-apisports-key": KEY } : {}, signal: AbortSignal.timeout(30000) });
      j = await r.json();
    } catch (e) { log("  ! Netzwerkfehler", endpoint, e.message); if (attempt < 2) continue; return null; }
    const errs = j && j.errors ? (Array.isArray(j.errors) ? j.errors : Object.values(j.errors)) : [];
    if (!errs.length) { if (!free) calls++; return j.response; }
    const msg = errs.join(" · ");
    if (/per minute|too many/i.test(msg)) {                // abgelehnte Abrufe zählen nicht zum Tageskontingent
      abgelehnt++;
      if (attempt < WARTEN.length) { await sleep(WARTEN[attempt]); continue; }
      log("  ! Minuten-Grenze, übersprungen:", endpoint, base);
      return null;
    }
    if (!free) calls++;
    if (/request limit for the day/i.test(msg)) { stopped = "Tageskontingent von API-Football aufgebraucht"; budget = calls; }
    log("  ! API-Fehler", endpoint, base, msg);
    return null;
  }
  return null;
}

/* ---------------- Daten verschlanken ---------------- */
function slimFixture(f) {
  return {
    fixture: {
      id: f.fixture.id, date: f.fixture.date, timestamp: f.fixture.timestamp, referee: f.fixture.referee || null,
      venue: { name: f.fixture.venue && f.fixture.venue.name || null, city: f.fixture.venue && f.fixture.venue.city || null },
      status: { short: f.fixture.status.short, elapsed: f.fixture.status.elapsed ?? null, extra: f.fixture.status.extra ?? null }
    },
    league: { id: f.league.id, name: f.league.name, country: f.league.country, logo: f.league.logo, round: f.league.round, season: f.league.season, rank: leagueRank(f.league) },
    teams: {
      home: { id: f.teams.home.id, name: f.teams.home.name, logo: f.teams.home.logo, winner: f.teams.home.winner },
      away: { id: f.teams.away.id, name: f.teams.away.name, logo: f.teams.away.logo, winner: f.teams.away.winner }
    },
    goals: f.goals,
    score: f.score
  };
}
function slimDetail(f) {
  const p = x => x ? { id: x.id ?? null, name: x.name ?? null } : { id: null, name: null };
  return {
    id: f.fixture.id,
    saved: new Date().toISOString(),
    fixture: slimFixture(f),
    events: (f.events || []).map(e => ({ time: { elapsed: e.time.elapsed, extra: e.time.extra ?? null }, team: { id: e.team && e.team.id }, player: p(e.player), assist: p(e.assist), type: e.type, detail: e.detail, comments: e.comments || null })),
    lineups: (f.lineups || []).map(l => ({
      team: { id: l.team.id, name: l.team.name, logo: l.team.logo, colors: l.team.colors || null },
      coach: { name: l.coach && l.coach.name || null },
      formation: l.formation || null,
      startXI: (l.startXI || []).map(x => ({ player: { id: x.player.id, name: x.player.name, number: x.player.number, pos: x.player.pos, grid: x.player.grid } })),
      substitutes: (l.substitutes || []).map(x => ({ player: { id: x.player.id, name: x.player.name, number: x.player.number, pos: x.player.pos, grid: null } }))
    })),
    statistics: (f.statistics || []).map(s => ({ team: { id: s.team.id }, statistics: s.statistics })),
    players: (f.players || []).map(t => ({
      team: { id: t.team.id, name: t.team.name, logo: t.team.logo },
      players: (t.players || []).map(x => {
        const s = (x.statistics && x.statistics[0]) || {};
        const g = s.games || {}, gl = s.goals || {};
        return { player: { id: x.player.id, name: x.player.name }, statistics: [{ games: { rating: g.rating ?? null, captain: !!g.captain, minutes: g.minutes ?? null, substitute: !!g.substitute }, goals: { total: gl.total ?? null, assists: gl.assists ?? null } }] };
      }).filter(x => x.statistics[0].games.minutes || x.statistics[0].games.rating)
    }))
  };
}
const isRich = d => (d.lineups && d.lineups.length) || (d.statistics && d.statistics.length);

/* ---------------- Hauptablauf ---------------- */
const FERTIG = s => DONE.has(s) || DONE_NODETAIL.has(s) || DEAD.has(s);
const short = f => f.fixture.status.short;
const tageListe = () => fs.existsSync(path.join(DATA, "tage")) ? fs.readdirSync(path.join(DATA, "tage")).filter(f => f.endsWith(".json")).map(f => f.slice(0, 10)).sort() : [];

// Ist seit dem letzten Abruf vermutlich ein Spiel zu Ende gegangen?
function listeFaellig(d, today) {
  const day = readJSON(dayFile(d), null);
  if (!day) return true;
  const now = Date.now(), alt = now - Date.parse(day.updated);
  if (d === today && alt > 8 * 3600e3) return true;
  return day.fixtures.some(f => !FERTIG(short(f)) && f.fixture.timestamp * 1000 + 105 * 60e3 < now) && alt > 20 * 60e3;
}

async function main() {
  const today = ymd(new Date()), gestern = addDays(today, -1), now = Date.now();
  log(`Lauf (${MODE}): ${new Date().toISOString()} · Quelle: ${KEY ? "API-Football direkt" : "Worker"}`);
  const faellig = [today, gestern].filter(d => listeFaellig(d, today));
  if (MODE === "listen" && !faellig.length) { log("Keine neuen Ergebnisse fällig."); return; }

  // Kontingent (die Status-Abfrage zählt nicht mit)
  const st = await api("status", {}, { free: true });
  const req = st && st.requests ? st.requests : null;
  const prevIx = readJSON(path.join(DATA, "index.json"), {});
  const limit = req ? req.limit_day : 100;
  const gleicherTag = (prevIx.updated || "").slice(0, 10) === new Date().toISOString().slice(0, 10);
  const used = req ? req.current : (gleicherTag && prevIx.plan ? prevIx.plan.used : 0);
  const pro = limit > 1000;
  const free = Math.max(0, limit - used - RESERVE);
  // Gratis-Plan: bis 11 Uhr UTC höchstens 35, bis 17 Uhr 55 Abrufe – der Rest bleibt für den Abend
  const h = new Date().getUTCHours();
  const deckel = h < 11 ? 35 : h < 17 ? 55 : limit;
  budget = pro ? Math.min(free, 400) : Math.min(free, Math.max(3, deckel - used));
  if (MAX_RUN) budget = Math.min(budget, MAX_RUN);
  log(`Kontingent: ${used}/${limit}${req ? "" : " (geschätzt)"} → dieser Lauf darf ${budget} Abrufe machen`);

  /* 1) Ergebnisse: heute und gestern (nur diese Tage gibt der Gratis-Plan als Liste her) */
  let gotLists = 0;
  for (const d of faellig) {
    const list = await api("fixtures", { date: d, timezone: TZ });
    if (!list) continue;
    const mine = list.filter(wanted).map(slimFixture);
    writeJSON(dayFile(d), { date: d, updated: new Date().toISOString(), fixtures: mine });
    gotLists++;
    log(`Tag ${d}: ${mine.length} Spiele (${mine.filter(f => DONE.has(short(f))).length} beendet)`);
  }

  /* 2) Aufgaben: fehlende Ergebnisse älterer Tage nachholen + Details für beendete Spiele */
  let gotDetails = 0, gotFix = 0, offen = 0, luecken = 0;
  if (MODE !== "listen") {
    const tasks = [];
    for (const d of tageListe()) {
      const day = readJSON(dayFile(d), null); if (!day) continue;
      const age = Math.round((Date.parse(today) - Date.parse(d)) / 864e5);
      for (const f of day.fixtures) {
        const rank = f.league.rank, unten = f.league.country === "Germany" && rank >= 20;
        const ende = f.fixture.timestamp * 1000 + 115 * 60e3;
        if (!FERTIG(short(f))) {
          if (age < 2 || ende > now) continue;                                // heute/gestern kommt über die Liste
          luecken++;
          if (f._c && now - f._c < 3 * 864e5) continue;                       // kürzlich geprüft
          tasks.push({ id: f.fixture.id, date: d, score: rank + 20 + (unten ? 300 : 0) });
          continue;
        }
        if (!DONE.has(short(f)) || ende > now) continue;
        const have = readJSON(matchFile(f.fixture.id, d), null);
        if (have && (isRich(have) || have.retried || age > 1 || rank >= 500)) continue;
        offen++;
        tasks.push({ id: f.fixture.id, date: d, retry: !!have, score: rank + 100 + Math.min(age, 60) * 40 + (unten ? 400 : 0) + (have ? 3000 : 0) });
      }
    }
    tasks.sort((a, b) => a.score - b.score);
    log(`Offen: ${luecken} fehlende Ergebnisse, ${offen} Spiele ohne Details`);
    const per = pro ? 20 : 1;                                                 // Sammelabruf nur im Pro-Plan erlaubt
    for (let i = 0; i < tasks.length && calls < budget && !zeitUm(); i += per) {
      const chunk = tasks.slice(i, i + per), ids = chunk.map(x => x.id);
      const r = await api("fixtures", per > 1 && ids.length > 1 ? { ids: ids.join("-"), timezone: TZ } : { id: ids[0], timezone: TZ });
      if (!r) { if (stopped) break; continue; }
      for (const f of r) {
        const m = chunk.find(x => x.id === f.fixture.id); if (!m) continue;
        const day = readJSON(dayFile(m.date), null), k = day.fixtures.findIndex(x => x.fixture.id === m.id);
        const neu = slimFixture(f), warOffen = !FERTIG(short(day.fixtures[k]));
        neu._c = Date.now();
        if (ymd(new Date(neu.fixture.timestamp * 1000)) !== m.date) {         // Spiel wurde verlegt
          neu.verlegtAuf = neu.fixture.date; neu.fixture = { ...day.fixtures[k].fixture, status: { short: "PST", elapsed: null, extra: null } };
          neu.goals = { home: null, away: null };
        }
        if (DONE.has(short(neu))) {
          const det = slimDetail(f);
          if (m.retry) det.retried = true;
          writeJSON(matchFile(m.id, m.date), det);
          gotDetails++;
        }
        if (warOffen && FERTIG(short(neu))) { gotFix++; luecken--; }
        day.fixtures[k] = neu;
        writeJSON(dayFile(m.date), day);
      }
    }
  }

  /* 3) Übersicht + Saison-Datei (Grundlage für Vereinsseiten, Form und Suche) */
  const days = {}, S = { teams: {}, ligen: {}, spiele: [] };
  for (const d of tageListe()) {
    const day = readJSON(dayFile(d), null); if (!day) continue;
    let det = 0, fin = 0, changed = false;
    for (const f of day.fixtures) {
      const s = short(f), ex = fs.existsSync(matchFile(f.fixture.id, d));
      if (DONE.has(s) || DONE_NODETAIL.has(s)) {
        fin++;
        const H = f.teams.home, A = f.teams.away;
        S.teams[H.id] = [H.name, H.logo]; S.teams[A.id] = [A.name, A.logo];
        S.ligen[f.league.id] = [f.league.name, f.league.country, f.league.logo, f.league.rank, f.league.season];
        S.spiele.push([d, f.fixture.id, f.league.id, H.id, A.id, f.goals.home, f.goals.away, H.winner === true ? 1 : A.winner === true ? 2 : 0, ex ? 1 : 0]);
      }
      if (ex) det++;
      if (!!f._d !== ex) { f._d = ex ? 1 : 0; changed = true; }
    }
    if (changed) writeJSON(dayFile(d), day);
    days[d] = { n: day.fixtures.length, f: fin, d: det };
  }
  writeJSON(path.join(DATA, "saison.json"), S);
  writeJSON(path.join(DATA, "index.json"), {
    updated: new Date().toISOString(), plan: { used: used + calls, limit, pro }, days,
    lastRun: { calls, details: gotDetails, nachgeholt: gotFix, listen: gotLists, luecken, note: stopped || null }
  });
  log(`Fertig: ${calls} Abrufe (${abgelehnt} abgelehnt) · ${gotLists} Tageslisten · ${gotFix} Ergebnisse nachgeholt · ${gotDetails} Spiele mit Details${stopped ? " · Stopp: " + stopped : ""}`);
}

main().catch(e => { console.error(e); LOGLINES.push("FEHLER: " + (e && e.stack || e)); process.exitCode = 1; })
  .finally(() => {
    if (MODE === "listen" && !calls && !abgelehnt) return;
    try { writeJSON(path.join(DATA, "protokoll.json"), { at: new Date().toISOString(), lines: LOGLINES.slice(-200) }); } catch (e) {}
  });
