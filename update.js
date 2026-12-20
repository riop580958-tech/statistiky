// Stáhne tabulky s vyloučeními z webů lig v pravém prohlížeči a pošle je na tvůj web (tabulka.php).
// Spouští ho GitHub Actions podle časovače, takže nepotřebuješ zapnutý počítač.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');

const ENDPOINT = (process.env.ENDPOINT || '').trim();     // např. https://statistiky.gamer.free/tabulka.php
const TOKEN    = (process.env.PUSH_TOKEN || '').trim();   // stejný jako PUSH_TOKEN v tabulka.php

// ===== Uložení dat do repozitáře (aby je šlo číst přímo z GitHubu) =====
// Soubor: data/vyloceni.json   (veřejně na raw.githubusercontent.com/<uživatel>/<repozitář>/main/data/vyloceni.json)
// Struktura: { "ligy": { "<key>": { "aktualizovano": "ISO čas", "tymy": [ { "team": "...", "gp": 26, "pen": 118 } ] } } }
// "aktualizovano" se změní jen když se změní data dané ligy, takže se zbytečně necommituje.
const DATA_FILE = path.join(__dirname, 'data', 'vyloceni.json');

function loadStore() {
  try {
    const j = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (j && j.ligy) return j;
  } catch (e) { /* soubor ještě neexistuje */ }
  return { ligy: {} };
}

function saveLeague(store, key, rows) {
  const clean = rows.map(r => ({ team: r.team, gp: r.gp, pen: r.pen }));
  const old = store.ligy[key];
  const changed = !old || JSON.stringify(old.tymy) !== JSON.stringify(clean);
  if (changed) store.ligy[key] = { aktualizovano: new Date().toISOString(), tymy: clean };
  return changed;
}

// Kontrola, že tabulka dává smysl (jedinečné názvy týmů, žádné texty z menu). Špatná data se neukládají.
function rowsLookValid(rows) {
  const bad = /standings|live score|^team$|^joukkue$|^club$|^tým$/i;
  const names = rows.map((r) => r.team.trim().toLowerCase());
  return new Set(names).size === names.length && !rows.some((r) => bad.test(r.team.trim()));
}

function writeStore(store) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const sorted = { ligy: {} };
  Object.keys(store.ligy).sort().forEach(k => { sorted.ligy[k] = store.ligy[k]; });
  fs.writeFileSync(DATA_FILE, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
}

/* ===== SEM VLOŽ ADRESY STRÁNEK S TABULKOU VYLOUČENÍ =====
   key   = záložka v tabulce průměrů (neměň)
   url   = adresa stránky, kde je vidět tabulka s vyloučeními (zkopíruj z adresního řádku)
   click = (nepovinné) text záložky, na kterou je potřeba kliknout, aby se tabulka zobrazila */
const LEAGUES = [
  { key: 'finsko',    nameNearest: true, url: 'https://liiga.fi/en/stats/teamstats/season?sarja=runkosarja&tilasto=rangaistukset&kaudesta=2027&kauteen=2027&sarake=2' },
  { key: 'maxaliga',  http: { gp: ['gp'], pen: ['2min'] }, url: 'https://www.hokej.cz/maxa-liga/stats-center/team-stats?season=2026&competition=7563&stats-order=p2&stats-direction=desc&stats-section=penalty' },
  { key: 'cesko',     http: { gp: ['gp'], pen: ['2min'] }, url: 'https://www.hokej.cz/tipsport-extraliga/stats-center/team-stats?season=2026&competition=7562&stats-order=p2&stats-direction=desc&stats-section=penalty' },
  { key: 'slovensko', http: { gp: ['z', 'gp'], pen: ['p2'] }, url: 'https://www.hockeyslovakia.sk/sk/stats/competitors/1197/tipsport-liga?StatsType=penalties&sort=Penalties2&sortdirection=1' },
  { key: 'svedsko',   url: 'https://www.shl.se/game-stats/teams/penalty?state=active&ssgtUuid=qa98unlbd6&moduleType=result&count=25&provider=statnet&sortKey=Minor&invert=true' },
  { key: 'svycarsko', url: 'https://www.nationalleague.ch/team-stat/pim' },
  { key: 'rakousko',  url: 'https://www.eishockey.at/en/game-center/ice/teams', click: 'Fair Play' },
  // Německo (DEL): oficiální web ligy, záložka Strafen. Sezónu v adrese skript přepíná sám (od září nová sezóna).
  { key: 'nemecko',   http: { gp: ['gp'], pen: ["2'", '2\u2019', '2\u2032'] }, url: `https://www.penny-del.org/statistik/saison-${seasonSlug()}/hauptrunde/teamstats/strafen` },
  // NHL: nejdřív oficiální API (rowsFn), když selže, zkusí se tabulka na webu nhl.com v prohlížeči (sloupec Minors)
  { key: 'nhl',       rowsFn: nhlRows, url: 'https://www.nhl.com/stats/teams?report=penalties&reportType=season&seasonFrom=20262027&seasonTo=20262027&gameType=2&sort=minors&page=0&pageSize=50' },
];
/* ======================================================== */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// Tahle funkce běží uvnitř stránky: najde tabulku se zápasy a 2min vyloučeními (stejná logika jako v Tampermonkey skriptu).
function extractInPage(opts) {
  var NEAREST = !!(opts && opts.nearest);
  var GAMES = /^(z|gp|sp|o|ott|pel|pelit|ottelut|zap|z\u00e1pasy|zapasy|spiele|games|matches|games played)\.?$/;
  var PEN = /^(p2|minor|min2|2 ?-?min\.?|2['\u2019\u2032\u00b4`]?|(.* )?2 ?min.*|.*j\u00e4\u00e4h.*2.*|.*2-?minuten.*|.*zweiminuten.*|.*minor.*|.*kleine strafe.*)$/;
  function norm(t) { return (t || '').replace(/[\u25B2\u25BC\u25B4\u25BE\u2191\u2193\u2195]/g, '').replace(/[\s\u00a0]+/g, ' ').trim().toLowerCase(); }
  function isGames(t) { return GAMES.test(t) || t === 'g'; }
  function isPen(t) { return PEN.test(t) && !/pim|avg|%|\/gp|per game|pro spiel/.test(t); }
  function ownText(el) { var t = '', n = el.firstChild; while (n) { if (n.nodeType === 3) t += n.nodeValue; n = n.nextSibling; } return t; }
  function numOf(t) { var m = (t || '').replace(/\u00a0/g, ' ').trim(); return /^-?\d+([.,]\d+)?$/.test(m) ? parseFloat(m.replace(',', '.')) : NaN; }
  function cellText(c) { return (c.textContent || '').replace(/[\s\u00a0]+/g, ' ').trim(); }

  function geometry() {
    var all = document.body ? document.body.getElementsByTagName('*') : [], gs = [], ps = [], nums = [], texts = [], i;
    for (i = 0; i < all.length; i++) {
      var el = all[i], tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue;
      var txt = ownText(el), n = norm(txt);
      if (!n || n.length > 40) continue;
      var r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      var c = { cx: r.left + r.width / 2, cy: r.top + r.height / 2, txt: txt.trim() };
      if (n.length <= 30) { if (isGames(n)) { c.weak = (n === 'g'); gs.push(c); } else if (isPen(n)) ps.push(c); }
      c.v = numOf(txt);
      if (!isNaN(c.v)) nums.push(c); else if (/[A-Za-z\u00c0-\u024f]{2}/.test(txt)) texts.push(c);
    }
    var TOL = 30, groups = [];
    ps.forEach(function (P) {
      var G = null, bs = 1e9;
      gs.forEach(function (g) {
        var dx = Math.abs(g.cx - P.cx), score = dx + (g.weak ? 100000 : 0);
        if (Math.abs(g.cy - P.cy) < 12 && dx > 3 && score < bs) { bs = score; G = g; }
      });
      if (!G) return;
      var col = nums.filter(function (q) { return q.cy > P.cy + 6 && Math.abs(q.cx - P.cx) < TOL; }).sort(function (a, b) { return a.cy - b.cy; });
      var last = P.cy, rows = [];
      for (var k = 0; k < col.length; k++) {
        var p = col[k];
        if (p.cy - last > 80) break;
        last = p.cy;
        var g = null, gb = 1e9;
        nums.forEach(function (q) { var dx = Math.abs(q.cx - G.cx); if (Math.abs(q.cy - p.cy) < 8 && dx < TOL && dx < gb) { gb = dx; g = q; } });
        if (g && g.v > 0 && Math.round(p.v) === p.v) {
          var team = null, tx = NEAREST ? -1e9 : 1e9, limit = Math.min(G.cx, P.cx) - 5;
          texts.forEach(function (t) {
            if (Math.abs(t.cy - p.cy) >= 14 || t.cx >= limit) return;
            if (NEAREST ? t.cx > tx : t.cx < tx) { tx = t.cx; team = t.txt; }
          });
          if (team) rows.push({ team: team, gp: g.v, pen: p.v });
        }
      }
      if (rows.length) groups.push({ cy: P.cy, rows: rows });
    });
    return groups;
  }

  function fromTables() {
    var groups = [], tables = document.getElementsByTagName('table');
    for (var t = 0; t < tables.length; t++) {
      var tb = tables[t], trs = tb.rows;
      if (!trs || trs.length < 5) continue;
      for (var h = 0; h < Math.min(3, trs.length); h++) {
        var hc = trs[h].cells, gi = -1, pi = -1, ti = -1, weak = -1, i;
        for (i = 0; i < hc.length; i++) {
          var n = norm(cellText(hc[i]));
          if (!n || n.length > 30) continue;
          if (gi < 0 && isGames(n)) { if (n === 'g') { if (weak < 0) weak = i; } else gi = i; continue; }
          if (pi < 0 && isPen(n)) { pi = i; continue; }
          if (ti < 0 && /^(team|t\u00fdm|tym|t\u00edm|klub|club|lag|joukkue|mannschaft|verein|dru\u017estvo)$/.test(n)) ti = i;
        }
        if (gi < 0) gi = weak;
        if (gi < 0 || pi < 0) continue;
        var rows = [];
        for (var r = h + 1; r < trs.length; r++) {
          var c = trs[r].cells;
          if (c.length <= Math.max(gi, pi)) continue;
          var g = numOf(cellText(c[gi])), p = numOf(cellText(c[pi]));
          if (isNaN(g) || isNaN(p) || g <= 0 || Math.round(p) !== p) continue;
          var team = (ti >= 0 && ti < c.length) ? cellText(c[ti]) : null;
          if (!team) for (var k = 0; k < c.length; k++) if (k !== gi && k !== pi && /[A-Za-z\u00c0-\u024f]{2}/.test(cellText(c[k]))) { team = cellText(c[k]); break; }
          if (team) rows.push({ team: team, gp: g, pen: p });
        }
        if (rows.length >= 4) { groups.push({ cy: tb.getBoundingClientRect().top, rows: rows }); break; }
      }
    }
    return groups;
  }

  function pickBest(gr) {
    var b = [];
    gr.sort(function (a, c) { return a.cy - c.cy; });
    for (var q = 0; q < gr.length; q++) if (gr[q].rows.length >= 8) { b = gr[q].rows; break; }
    if (!b.length) gr.forEach(function (g) { if (g.rows.length > b.length) b = g.rows; });
    return b;
  }
  var best = pickBest(geometry());
  if (best.length < 8) { var vt = pickBest(fromTables()); if (vt.length > best.length) best = vt; }
  return best;
}

// ===== Přímé stažení tabulky bez prohlížeče (pro weby, kde je tabulka rovnou v HTML: hokej.cz, hockeyslovakia.sk) =====
function parseHtmlTable(html, cfg) {
  const $ = cheerio.load(html);
  const clean = (t) => (t || '').replace(/[\s\u00a0]+/g, ' ').trim();
  const first = (t) => clean(t).toLowerCase().split(' ')[0];   // "P2 (Vylúčenia na 2 min)" -> "p2"
  let best = [];
  $('table').each((_, tb) => {
    const trs = $(tb).find('tr').toArray();
    if (trs.length < 5) return;
    for (let h = 0; h < Math.min(3, trs.length); h++) {
      const heads = $(trs[h]).find('th,td').toArray().map((c) => first($(c).text()));
      const gi = heads.findIndex((c) => cfg.gp.includes(c));
      const pi = heads.findIndex((c) => cfg.pen.includes(c));
      if (gi < 0 || pi < 0) continue;
      const rows = [];
      for (let r = h + 1; r < trs.length; r++) {
        const cells = $(trs[r]).find('td,th').toArray().map((c) => clean($(c).text()));
        if (cells.length <= Math.max(gi, pi)) continue;
        const g = Number(cells[gi].replace(',', '.')), p = Number(cells[pi].replace(',', '.'));
        if (!Number.isFinite(g) || !Number.isFinite(p) || g <= 0 || Math.round(p) !== p) continue;
        let team = null;
        for (let k = 0; k < cells.length; k++) {
          if (k !== gi && k !== pi && /[A-Za-z\u00c0-\u024f]{2}/.test(cells[k])) { team = cells[k]; break; }
        }
        if (team) rows.push({ team, gp: g, pen: p });
      }
      if (rows.length > best.length) best = rows;
      break;
    }
  });
  return best;
}

async function rowsViaHttp(lg) {
  try {
    const res = await fetch(lg.url, {
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'cs,en;q=0.8' },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) { console.log(`  přímé stažení: HTTP ${res.status}, zkouším prohlížeč`); return []; }
    const rows = parseHtmlTable(await res.text(), lg.http);
    console.log(`  přímé stažení: nalezeno řádků ${rows.length}`);
    return rows;
  } catch (e) {
    console.log('  přímé stažení selhalo:', String(e.message || e).split('\n')[0], '- zkouším prohlížeč');
    return [];
  }
}

async function bestRows(page, opts) {
  let best = [];
  for (const frame of page.frames()) {
    try {
      const rows = await frame.evaluate(extractInPage, opts || {});
      if (rows.length >= 8) return rows;
      if (rows.length > best.length) best = rows;
    } catch (e) { /* rámec může být nedostupný */ }
  }
  return best;
}

// Když stránka nejde přečíst, vypíše do logu, co na ní skript vidí (pomůže najít, co se změnilo).
async function diagnose(page) {
  try {
    const info = await page.evaluate(() => {
      const own = (el) => { let t = ''; for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 3) t += n.nodeValue; return t.replace(/\s+/g, ' ').trim(); };
      const set = new Set();
      document.querySelectorAll('body *').forEach((el) => { const t = own(el); if (t && t.length <= 14 && !/^[\d.,:%-]+$/.test(t)) set.add(t); });
      return {
        title: document.title, url: location.href, tables: document.getElementsByTagName('table').length,
        texts: Array.from(set).slice(0, 80), body: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 300),
      };
    });
    console.log(`  DIAGNOSTIKA: titulek="${info.title}" | adresa=${info.url} | tabulek: ${info.tables} | rámců: ${page.frames().length}`);
    console.log(`  DIAGNOSTIKA krátké texty: ${info.texts.join(' | ')}`);
    console.log(`  DIAGNOSTIKA začátek stránky: ${info.body}`);
  } catch (e) { console.log('  diagnostika selhala:', String(e.message || e).split('\n')[0]); }
}

// Zavře běžnou cookie lištu, která může zakrývat tabulku.
async function acceptCookies(page) {
  const re = /^(accept all|accept|allow all|agree|i agree|alle akzeptieren|akzeptieren|alle zulassen|zustimmen|einverstanden|souhlasím|přijmout vše|hyväksy kaikki)$/i;
  for (const frame of page.frames()) {
    try {
      const btn = frame.getByRole('button', { name: re }).first();
      if (await btn.count()) { await btn.click({ timeout: 2000 }); console.log('  potvrdil jsem cookie lištu'); return; }
    } catch (e) { /* tlačítko tu není */ }
  }
}

// ===== Společné pomocné funkce =====
// Dnešní datum (a posun ve dnech) v pražském čase ve tvaru RRRR-MM-DD
function pragueDate(offsetDays) {
  const d = new Date(Date.now() + (offsetDays || 0) * 86400000);
  return d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
}

// Název sezóny do adres, např. 2026-27 (nová sezóna začíná v září)
function seasonSlug() {
  const [y, m] = pragueDate(0).split('-').map(Number);
  const start = m >= 9 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

// ===== NHL: počet 2min trestů (minors) z oficiálního API, které používá i nhl.com/stats =====
async function nhlRows() {
  try {
    const [y, m] = pragueDate(0).split('-').map(Number);
    const startYear = m >= 9 ? y : y - 1;                       // sezóna začíná v říjnu: od září = nová sezóna
    const season = `${startYear}${startYear + 1}`;               // např. 20262027
    const q = 'isAggregate=false&isGame=false&start=0&limit=50'
      + '&sort=' + encodeURIComponent('[{"property":"minors","direction":"DESC"}]')
      + '&factCayenneExp=' + encodeURIComponent('gamesPlayed>=1')
      + '&cayenneExp=' + encodeURIComponent(`gameTypeId=2 and seasonId<=${season} and seasonId>=${season}`);
    const res = await fetch('https://api.nhle.com/stats/rest/en/team/penalties?' + q, {
      headers: { 'User-Agent': UA, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) { console.log(`  NHL API: HTTP ${res.status}, zkouším prohlížeč`); return []; }
    const j = await res.json();
    const arr = Array.isArray(j.data) ? j.data : [];
    if (!arr.length) { console.log('  NHL API: prázdná odpověď, zkouším prohlížeč'); return []; }
    const rows = arr
      .map((r) => ({ team: r.teamFullName || r.teamName, gp: Number(r.gamesPlayed), pen: Number(r.minors != null ? r.minors : r.minorPenalties) }))
      .filter((r) => r.team && Number.isFinite(r.gp) && r.gp > 0 && Number.isFinite(r.pen));
    if (rows.length < 8) console.log('  NHL API: chybí očekávaná pole, dostupná pole:', Object.keys(arr[0]).join(', '));
    else console.log(`  NHL API: sezóna ${season}, týmů ${rows.length}`);
    return rows;
  } catch (e) {
    console.log('  NHL API selhalo:', String(e.message || e).split('\n')[0], '- zkouším prohlížeč');
    return [];
  }
}

// ===== Rozpis zápasů: všechny hokejové zápasy dne z Livesportu → data/zapasy.json =====
// Struktura: { "aktualizovano": "ISO", "dny": { "RRRR-MM-DD": [ { "zeme": "FINSKO", "liga": "Liiga", "cas": "17:30", "domaci": "...", "hoste": "..." } ] } }
// Uchovává se dnešek a zítřek. Skóre ani stav se neukládají, aby se soubor zbytečně neměnil.
const SCHEDULE_FILE = path.join(__dirname, 'data', 'zapasy.json');
const SCHEDULE_PAGES = [
  { offset: 0, url: 'https://www.livesport.cz/hokej/' },
  { offset: 1, url: 'https://www.livesport.cz/hokej/zitra/' },
];

// Běží uvnitř stránky Livesportu: projde nadpisy lig a zápasy ve stejném pořadí, v jakém jsou na stránce.
// Liga: z nadpisu (.wclLeagueHeader / .event__header), a když ho stránka nemá, z odkazu /hokej/<země>/<soutěž>/.
// Čas: z prvku s časem, a když není, z prvního textu ve tvaru HH:MM uvnitř zápasu.
function extractMatches() {
  function clean(t) { return (t || '').replace(/[\s\u00a0]+/g, ' ').trim(); }
  function pick(el, sels) {
    for (var i = 0; i < sels.length; i++) { var x = el.querySelector(sels[i]); if (x && clean(x.textContent)) return x; }
    return null;
  }
  function slugName(sl) { sl = decodeURIComponent(sl || '').replace(/-/g, ' '); return sl.charAt(0).toUpperCase() + sl.slice(1); }
  var TIME = /^(\d{1,2}\.\s?\d{1,2}\.\s*)?\d{1,2}:\d{2}$/;
  function findTime(el) {
    var x = pick(el, ['.event__time', '.event__stage', '.event__stage--block']);
    if (x && TIME.test(clean(x.textContent))) return clean(x.textContent);
    var all = el.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      if (all[i].children.length === 0) { var t = clean(all[i].textContent); if (TIME.test(t)) return t; }
    }
    return x ? clean(x.textContent) : '';
  }
  var haveHeaders = document.querySelectorAll('.wclLeagueHeader, .event__header').length > 0;
  var nodes = document.querySelectorAll('.wclLeagueHeader, .event__header, .event__match, [class*="event__match"], a[href^="/hokej/"]');
  var out = [], zeme = '', liga = '', seen = [];
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    if (seen.indexOf(el) >= 0) continue;
    seen.push(el);
    var cls = typeof el.className === 'string' ? el.className : '';
    if (/(^|\s)event__match(\s|$)/.test(cls)) {
      var h = pick(el, ['.event__homeParticipant', '.event__participant--home']);
      var a = pick(el, ['.event__awayParticipant', '.event__participant--away']);
      if (!h || !a) continue;
      out.push({ zeme: zeme, liga: liga, cas: findTime(el), domaci: clean(h.textContent), hoste: clean(a.textContent) });
    } else if (el.tagName === 'A') {
      if (haveHeaders || el.closest('.event__match, [class*="event__match"]')) continue;
      var m = (el.getAttribute('href') || '').match(/^\/hokej\/([^\/]+)\/([^\/?#]+)\/?$/);
      if (!m || m[1] === 'zitra' || m[1] === 'vcera') continue;
      zeme = slugName(m[1]);
      liga = clean(el.textContent) || slugName(m[2]);
    } else if (/wclLeagueHeader|event__header/.test(cls) && !/__/.test(cls.replace(/event__header/g, '').replace(/wclLeagueHeader/g, ''))) {
      var c = pick(el, ['.event__title--type', '[class*="LeagueHeader__overline"]', '[class*="overline"]']);
      var n = pick(el, ['.event__title--name', '[class*="LeagueHeader__headline"]', '[class*="headline"]']);
      zeme = c ? clean(c.textContent) : '';
      liga = n ? clean(n.textContent) : clean(el.textContent).slice(0, 60);
    }
  }
  return out;
}

// ===== Které soutěže se do rozpisu ukládají =====
// Livesport má stovky soutěží, uloží se jen těchto devět (s NHL). "soutez" je klíč, který se pak hodí k datům v vyloceni.json.
// NHL se do "dny" neukládá, je zvlášť v "nhl_us" podle amerického data.
const WANTED = [
  { key: 'finsko',    zeme: /finsk|finland/,        liga: /^liiga$/,
    teams: /hifk|ifk helsinki|k-espoo|espoo|kalpa|\bjyp\b|jokerit|kookoo|assat|\bsport\b|tappara|karpat|\bhpk\b|hameenlinna|ilves|\btps\b|pelicans|lahti|lukko|rauma|jukurit|saipa/ },
  { key: 'nemecko',   zeme: /nemeck|german/,        liga: /^(del|penny del)$/,
    teams: /augsburg|bremerhaven|eisbaren|ingolstadt|koln|kolner|kolin n|mannheim|munchen|mnichov|krefeld|nurnberg|norimberk|straubing|schwenning|iserlohn|frankfurt|wolfsburg/ },
  { key: 'slovensko', zeme: /slovensk|slovak/,      liga: /tipsport/,
    teams: /nitra|slovan|bystrica|kosice|spisska|zilina|zvolen|poprad|michalovce|presov|trencin|liptovsky|mikulas/ },
  { key: 'cesko',     zeme: /cesk|czech/,           liga: /extraliga/,
    teams: /olomouc|mountfield|hradec|boleslav|budejovice|sparta|trinec|pardubice(?! b)|litvinov|vitkovice|liberec|kladno|kometa|plzen|karlovy/ },
  { key: 'maxaliga',  zeme: /cesk|czech/,           liga: /maxa/,
    teams: /jihlava|vsetin|kolin(?! n)|litomerice|pardubice b|sokolov|prerov|havirov|chomutov|tabor|zlin|slavia|trebic|frydek/ },
  { key: 'svycarsko', zeme: /svycarsk|switzerland/, liga: /^national league$/,
    teams: /ajoie|\bbiel\b|ambri|zsc|curych|zurich|\bbern\b|fribourg|davos|lugano|\bzug\b|kloten|lausanne|servette|langnau|tigers|rapperswil|lakers/ },
  { key: 'svedsko',   zeme: /svedsk|sweden/,        liga: /^shl$/,
    teams: /farjestad|djurgarden|lulea|skelleftea|frolunda|malmo|rogle|bjorkloven|linkoping|hv71|timra|orebro|brynas|vaxjo/ },
  { key: 'rakousko',  zeme: /rakous|austria/,      liga: /ice hockey league|^ice$/,
    teams: /ferencvaros|fehervar|vienna|viden|salzburg|milano|graz|klagenfurt|vorarlberg|linz|linec|innsbruck|bolzano|bolzan|olimpija|villach|pustertal|valpusteria|sudtirol/ },
  { key: 'nhl',       zeme: /usa|spojene|united states/, liga: /^nhl$/, teams: null, skip: true },
];
function normText(t) { return (t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim(); }
// 1. podle názvu soutěže (spolehlivé), 2. když ho stránka nedala, podle názvů obou týmů
function classifyMatch(m) {
  const z = normText(m.zeme), l = normText(m.liga);
  if (z || l) {
    const w = WANTED.find((x) => x.liga.test(l) && (!z || x.zeme.test(z)));
    return w ? w : null;
  }
  const d = normText(m.domaci), h = normText(m.hoste);
  if (/\s(z|w|u\d{2})$/.test(d) || /\s(z|w|u\d{2})$/.test(h)) return null;   // ženy a juniorské týmy (Ž, U20 ...)
  return WANTED.find((x) => x.teams && x.teams.test(d) && x.teams.test(h)) || null;
}
function filterWanted(list) {
  let kept = list.map((m) => ({ m, w: classifyMatch(m) })).filter((x) => x.w && !x.w.skip).map((x) => ({ ...x.m, soutez: x.w.key }));
  if (kept.length === 0 && list.length >= 5 && list.some((m) => m.liga)) {
    // názvy soutěží na stránce vypadají jinak, než čekám: použít názvy týmů
    kept = list.map((m) => ({ m, w: classifyMatch({ ...m, zeme: '', liga: '' }) })).filter((x) => x.w && !x.w.skip).map((x) => ({ ...x.m, soutez: x.w.key }));
    console.log('  názvy soutěží na stránce nesedí, použil jsem názvy týmů');
  }
  return kept;
}

function normalizeMatches(raw) {
  const seen = new Set(), out = [];
  for (const m of raw) {
    const t = (m.cas || '').match(/(\d{1,2}):(\d{2})\s*$/);
    const cas = t ? `${t[1].padStart(2, '0')}:${t[2]}` : '';
    const rec = { zeme: m.zeme, liga: m.liga, cas, domaci: m.domaci, hoste: m.hoste };
    const k = `${rec.liga}|${rec.domaci}|${rec.hoste}`;
    if (seen.has(k) || !rec.domaci || !rec.hoste) continue;
    seen.add(k); out.push(rec);
  }
  return out;
}

// Rozehraný nebo dohraný zápas nemá na stránce čas začátku, tak ho převezmeme z předchozího běhu.
function mergeKnownTimes(fresh, old) {
  const known = new Map((old || []).filter((m) => m.cas).map((m) => [`${m.liga}|${m.domaci}|${m.hoste}`, m.cas]));
  return fresh.map((m) => (m.cas ? m : { ...m, cas: known.get(`${m.liga}|${m.domaci}|${m.hoste}`) || '' }));
}

function loadSchedule() {
  try { const j = JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8')); if (j && j.dny) return j; } catch (e) { /* ještě neexistuje */ }
  return { dny: {} };
}

async function scrapeSchedule(ctx, sched) {
  for (const pg of SCHEDULE_PAGES) {
    const day = pragueDate(pg.offset);
    console.log(`- rozpis ${day}: ${pg.url}`);
    const page = await ctx.newPage();
    let raw = [];
    try {
      await page.goto(pg.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      for (let attempt = 0; attempt < 4 && raw.length < 5; attempt++) {
        await page.waitForTimeout(attempt === 0 ? 5000 : 4000);
        if (attempt <= 1) await acceptCookies(page);
        raw = await page.evaluate(extractMatches);
      }
      if (raw.length < 5) {
        const info = await page.evaluate(() => {
          const cls = new Set();
          document.querySelectorAll('[class*="event"], [class*="League"], [class*="league"]').forEach((e) => { if (typeof e.className === 'string') e.className.split(/\s+/).forEach((c) => { if (c) cls.add(c); }); });
          return { title: document.title, url: location.href, classes: Array.from(cls).slice(0, 60), body: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 300) };
        });
        console.log(`  DIAGNOSTIKA: titulek="${info.title}" | adresa=${info.url}`);
        console.log(`  DIAGNOSTIKA třídy: ${info.classes.join(' ')}`);
        console.log(`  DIAGNOSTIKA začátek stránky: ${info.body}`);
      }
    } catch (e) {
      console.log('  chyba při načtení:', String(e.message || e).split('\n')[0]);
    }
    await page.close();
    const all = normalizeMatches(raw);
    if (all.length >= 5) {
      const matches = mergeKnownTimes(filterWanted(all), sched.dny[day]);
      sched.dny[day] = matches;
      const bySoutez = {};
      matches.forEach((m) => { bySoutez[m.soutez] = (bySoutez[m.soutez] || 0) + 1; });
      console.log(`  na stránce ${all.length} zápasů, z toho ${matches.length} v mých soutěžích`);
      Object.keys(bySoutez).forEach((k) => console.log(`    ${k}: ${bySoutez[k]}`));
    } else {
      console.log(`  zápasy se nenašly (${all.length}), ponechávám předchozí data dne ${day}`);
    }
  }
  // zahodit dny starší než dnešek
  const keep = new Set(SCHEDULE_PAGES.map((p) => pragueDate(p.offset)));
  Object.keys(sched.dny).forEach((d) => { if (!keep.has(d)) delete sched.dny[d]; });
}

// ===== NHL podle amerického data (Eastern Time) =====
// Livesport řadí zápasy podle pražského data, takže noční NHL zápasy patří k "zítřku". Tady jsou zápasy podle toho,
// jak se hrají v USA: zápasy amerického dne D začínají u nás odpoledne až večer dne D a v noci dne D+1.
// Zdroj: oficiální NHL API. Uloženo jako "nhl_us": { "RRRR-MM-DD (americké datum)": [ { domaci, hoste, cas_cz, cas_et } ] }
function etDate(offsetDays) {
  return new Date(Date.now() + (offsetDays || 0) * 86400000).toLocaleDateString('sv-SE', { timeZone: 'America/New_York' });
}
function hhmm(iso, tz) {
  return new Date(iso).toLocaleTimeString('sv-SE', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
}
function nhlTeamName(t) {
  if (!t) return '';
  if (t.name && t.name.default) return t.name.default;
  const place = t.placeName && t.placeName.default, common = t.commonName && t.commonName.default;
  return place && common ? `${place} ${common}` : (common || place || t.abbrev || '');
}
function parseNhlSchedule(j, wanted) {
  const out = {};
  for (const wk of (j && j.gameWeek) || []) {
    if (!wanted.includes(wk.date)) continue;
    out[wk.date] = (wk.games || [])
      .filter((g) => g.gameType !== 1)                         // bez příprav
      .sort((a, b) => String(a.startTimeUTC).localeCompare(String(b.startTimeUTC)))
      .map((g) => ({ domaci: nhlTeamName(g.homeTeam), hoste: nhlTeamName(g.awayTeam), cas_cz: hhmm(g.startTimeUTC, 'Europe/Prague'), cas_et: hhmm(g.startTimeUTC, 'America/New_York') }))
      .filter((g) => g.domaci && g.hoste);
  }
  return out;
}
async function nhlUsSchedule(sched) {
  const days = [etDate(0), etDate(1)];
  console.log(`- NHL podle amerického data: ${days.join(', ')}`);
  try {
    const res = await fetch(`https://api-web.nhle.com/v1/schedule/${days[0]}`, { headers: { 'User-Agent': UA, 'Accept': 'application/json' }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) { console.log(`  NHL rozpis: HTTP ${res.status}, ponechávám předchozí data`); return; }
    const j = await res.json();
    const got = parseNhlSchedule(j, days);
    if (!Object.keys(got).length) { console.log('  NHL rozpis: žádný z dnů nenalezen, pole odpovědi:', Object.keys(j || {}).join(', ')); return; }
    sched.nhl_us = Object.assign({}, got);
    days.forEach((d) => console.log(`  ${d}: ${(got[d] || []).length} zápasů`));
  } catch (e) { console.log('  NHL rozpis selhal:', String(e.message || e).split('\n')[0]); }
}

// ===== Celý rozpis: Livesport + NHL (americké datum) → data/zapasy.json =====
function saveSchedule(sched, before) {
  const now = JSON.stringify({ dny: sched.dny, nhl_us: sched.nhl_us });
  if (now === before) { console.log('  data/zapasy.json beze změny'); return; }
  sched.aktualizovano = new Date().toISOString();
  fs.mkdirSync(path.dirname(SCHEDULE_FILE), { recursive: true });
  fs.writeFileSync(SCHEDULE_FILE, JSON.stringify({ aktualizovano: sched.aktualizovano, dny: sched.dny, nhl_us: sched.nhl_us || {} }, null, 2) + '\n', 'utf8');
  console.log('  uloženo do data/zapasy.json');
}
async function runSchedule(browser) {
  const sched = loadSchedule();
  const before = JSON.stringify({ dny: sched.dny, nhl_us: sched.nhl_us });
  try {
    const ctxCz = await browser.newContext({ viewport: { width: 1600, height: 1400 }, userAgent: UA, locale: 'cs-CZ', timezoneId: 'Europe/Prague' });
    await ctxCz.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
    await scrapeSchedule(ctxCz, sched);
    await ctxCz.close();
  } catch (e) { console.log('Rozpis zápasů selhal:', String(e.message || e).split('\n')[0]); }
  await nhlUsSchedule(sched);
  saveSchedule(sched, before);
}

// Odeslání dat probíhá uvnitř stránky tvého webu (v prohlížeči), takže projde ochranou aes.js.
async function push(page, key, rows) {
  const r = await page.evaluate(async ({ url, payload }) => {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      });
      return { status: res.status, text: await res.text() };
    } catch (e) { return { status: 0, text: String(e) }; }
  }, { url: `${ENDPOINT}?push=1&i=1`, payload: { token: TOKEN, league: key, rows } });
  let j = null;
  try { j = JSON.parse(r.text); } catch (e) {}
  if (j && j.ok) { console.log(`  OK   ${key}: uloženo ${j.count} týmů`); return true; }
  console.log(`  CHYBA ${key}: server odpověděl (${r.status}): ${r.text.slice(0, 200).replace(/\s+/g, ' ')}`);
  return false;
}

(async () => {
  // Režim jen pro rozpis: node update.js --zapasy (běží každý den v 19:00 pražského času)
  if (process.argv.includes('--zapasy')) {
    const br = await chromium.launch({ args: ['--disable-blink-features=AutomationControlled'] });
    await runSchedule(br);
    await br.close();
    console.log('Hotovo, rozpis zápasů aktualizován.');
    return;
  }
  const pushEnabled = !!(ENDPOINT && TOKEN);
  if (!pushEnabled) console.log('Chybí ENDPOINT nebo PUSH_TOKEN: data se uloží jen do data/vyloceni.json, na web se posílat nebudou.');
  const store = loadStore();
  const browser = await chromium.launch({ args: ['--disable-blink-features=AutomationControlled'] });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1400 }, userAgent: UA, locale: 'en-US' });
  await ctx.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
  let okCount = 0;

  // Stránka tvého webu: otevře se jako běžný prohlížeč, projde kontrolou aes.js a z ní se pak posílají data.
  const pushPage = await ctx.newPage();
  if (pushEnabled) {
    for (let i = 0; i < 4; i++) {
      try { await pushPage.goto(ENDPOINT + '?i=1', { waitUntil: 'domcontentloaded', timeout: 60000 }); } catch (e) {}
      await pushPage.waitForTimeout(4000);
      const html = await pushPage.content();
      if (!html.includes('aes.js')) { console.log('Kontrola serveru prošla.'); break; }
      console.log('Kontrola serveru ještě neprošla, zkouším znovu...');
    }
  }

  for (const lg of LEAGUES) {
    if (!lg.url || lg.url.startsWith('ZDE_')) { console.log(`- ${lg.key}: přeskočeno (není vyplněná adresa)`); continue; }
    console.log(`- ${lg.key}: ${lg.url}`);
    let rows = [];
    if (lg.rowsFn) rows = await lg.rowsFn(lg);
    else if (lg.http) rows = await rowsViaHttp(lg);          // nejdřív rychle bez prohlížeče, prohlížeč je záloha
    if (rows.length < 8) {
      const page = await ctx.newPage();
      try {
        const resp = await page.goto(lg.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        if (resp && resp.status() >= 400) console.log(`  stránka vrátila HTTP ${resp.status()}`);
        // Cloudflare kontrola ("Just a moment..."): počkáme až 40 s, jestli se sama vyřeší
        for (let w = 0; w < 20 && /just a moment|attention required/i.test(await page.title().catch(() => '')); w++) {
          if (w === 0) console.log('  Cloudflare kontrola, čekám...');
          await page.waitForTimeout(2000);
        }
        for (let attempt = 0; attempt < 4 && rows.length < 8; attempt++) {
          await page.waitForTimeout(attempt === 0 ? 6000 : 5000);
          if (attempt <= 1) await acceptCookies(page);
          if (lg.click && attempt === 1) {
            try { await page.getByText(new RegExp('^\\s*' + lg.click + '\\s*$', 'i')).first().click({ timeout: 5000 }); } catch (e) { console.log('  záložku se nepodařilo kliknout'); }
          }
          rows = await bestRows(page, { nearest: !!lg.nameNearest });
        }
        if (rows.length < 8) await diagnose(page);
      } catch (e) {
        console.log('  chyba při načtení:', String(e.message || e).split('\n')[0]);
      }
      await page.close();
    }
    if (rows.length >= 8 && !rowsLookValid(rows)) {
      console.log('  data vypadají špatně (duplicitní nebo nesmyslné názvy týmů), neukládám a mažu starý záznam ligy:', rows.slice(0, 4).map((r) => r.team).join(' | '));
      delete store.ligy[lg.key];
      rows = [];
    }
    if (rows.length >= 8) {
      const changed = saveLeague(store, lg.key, rows);
      console.log(`  uloženo do data/vyloceni.json (${rows.length} týmů, ${changed ? 'změna' : 'beze změny'})`);
      okCount++;
      if (pushEnabled) await push(pushPage, lg.key, rows);
    }
    else console.log(`  tabulku jsem nenašel (řádků: ${rows.length}), ponechávám předchozí data`);
  }

  // Rozpis zápasů (Livesport + NHL podle amerického data)
  await runSchedule(browser);

  await browser.close();
  writeStore(store);
  console.log(`Hotovo, načteno lig: ${okCount}`);
})();
