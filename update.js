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
    if (lg.http) rows = await rowsViaHttp(lg);          // nejdřív rychle bez prohlížeče, prohlížeč je záloha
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

  await browser.close();
  writeStore(store);
  console.log(`Hotovo, načteno lig: ${okCount}`);
})();
