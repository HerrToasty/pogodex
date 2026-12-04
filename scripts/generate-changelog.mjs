#!/usr/bin/env node
/**
 * Automatischer GameMaster-Changelog-Generator für GO-Dex.
 * Vergleicht echte Commits aus mgrann03/pokemon-resources (DialgaDex GameMaster)
 * mit deutschen Übersetzungen (locales/pokedata/de.json) und PvPoke-Rankings,
 * berechnet reale PvE-Raid-Rang- & eDPS-Deltas und schreibt changelog.json.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_FILE = path.join(REPO_ROOT, 'changelog.json');

const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_HEADERS = {
  'User-Agent': 'pogodex-changelog-bot/1.0',
  Accept: 'application/vnd.github+json',
  ...(GH_TOKEN ? { Authorization: `Bearer ${GH_TOKEN}` } : {})
};

const TYPE_EN_TO_DE = {
  Normal: 'Normal', Fire: 'Feuer', Water: 'Wasser', Grass: 'Pflanze', Electric: 'Elektro',
  Ice: 'Eis', Fighting: 'Kampf', Poison: 'Gift', Ground: 'Boden', Flying: 'Flug',
  Psychic: 'Psycho', Bug: 'Käfer', Rock: 'Gestein', Ghost: 'Geist', Dragon: 'Drache',
  Dark: 'Unlicht', Steel: 'Stahl', Fairy: 'Fee'
};

const CPM_40 = 0.79030001;
const CPM_42 = 0.8003; // Mega Level 4 (+2 Level Boost)

async function fetchJson(url, headers = { 'User-Agent': 'pogodex-changelog-bot/1.0' }) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchGithubApi(endpoint) {
  try {
    return await fetchJson(`https://api.github.com/${endpoint}`, GH_HEADERS);
  } catch (err) {
    try {
      const out = execFileSync('gh', ['api', endpoint], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
      return JSON.parse(out);
    } catch {
      return null;
    }
  }
}

async function fetchJsonSafe(url, headers) {
  try {
    return await fetchJson(url, headers);
  } catch {
    return null;
  }
}

function formatDateDE(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${dd}.${mm}.${yyyy}`;
}

function pkmKey(p) {
  return `${p.id}|${p.form || 'Normal'}`;
}

function buildPokemonDisplayDe(p, deLocale) {
  const baseDe = (deLocale?.species && deLocale.species[p.id]) || p.name || `#${p.id}`;
  const form = String(p.form || 'Normal');
  const nameEn = String(p.name || '');
  if (form === 'Normal') return baseDe;
  if (/^Primal/i.test(nameEn) || /Primal/i.test(form)) return `Proto-${baseDe}`;
  if (/^Mega/i.test(form) || /^Mega\s/i.test(nameEn)) {
    const xyz = form.match(/^Mega([XYZ])$/i) || nameEn.match(/\s+([XYZ])$/i);
    return `Mega-${baseDe}${xyz ? ` ${xyz[1].toUpperCase()}` : ''}`;
  }
  if (/Hisuian/i.test(form)) return `Hisui-${baseDe}`;
  if (/Galarian/i.test(form)) return `Galar-${baseDe}`;
  if (/Alolan/i.test(form)) return `Alola-${baseDe}`;
  if (/Paldean/i.test(form)) return `Paldea-${baseDe}`;
  return `${baseDe} (${form})`;
}

function inferPokemonId(p) {
  const form = String(p.form || 'Normal');
  const nameEn = String(p.name || '').toLowerCase();
  if (/^Mega/i.test(form) || /^mega\s/i.test(nameEn)) {
    const slug = nameEn
      .replace(/^mega\s+/, '')
      .replace(/\s+([xyz])$/, '-mega-$1')
      .replace(/[^a-z0-9-]+/g, '-');
    return slug.includes('-mega') ? slug : `${slug}-mega`;
  }
  if (/^primal\s/i.test(nameEn)) {
    return `${nameEn.replace(/^primal\s+/, '').replace(/[^a-z0-9]+/g, '-')}-primal`;
  }
  return `dex-${p.id}`;
}

function buildMoveDeMap(fmList, cmList, deLocale) {
  const map = {};
  const deMoves = deLocale?.moves || {};
  for (const m of [...(fmList || []), ...(cmList || [])]) {
    if (!m?.name) continue;
    const de = deMoves[String(m.id)];
    if (de) map[m.name] = de;
  }
  for (const m of cmList || []) {
    if (!m?.name || map[m.name]) continue;
    if (m.name.endsWith('+')) {
      const base = m.name.slice(0, -1).trim();
      if (map[base]) map[m.name] = `${map[base]}+`;
    }
  }
  return map;
}

function moveDe(enName, map) {
  if (!enName) return '';
  if (map[enName]) return map[enName];
  if (enName.endsWith('+')) {
    const base = enName.slice(0, -1).trim();
    if (map[base]) return `${map[base]}+`;
  }
  return enName;
}

/**
 * Kompakte DialgaDex-nahe PvE-eDPS-Bewertung für Rang-Vergleiche (Vorher vs. Nachher).
 */
function computeBestTypeEdps(p, fmByName, cmByName, targetTypeEn) {
  if (!p?.stats?.baseAttack || !p.released) return 0;
  const isMega = /mega|primal/i.test(String(p.form || '')) || /^(mega|primal)\s/i.test(String(p.name || ''));
  const hasSuperMax = isMega && Array.isArray(p.temp_cm) && p.temp_cm.length > 0;
  const cpm = hasSuperMax ? CPM_42 : CPM_40;
  const atk = (p.stats.baseAttack + 15) * cpm;
  const def = (p.stats.baseDefense + 15) * cpm;
  const hp = Math.floor((p.stats.baseStamina + 15) * cpm);
  const types = Array.isArray(p.types) ? p.types : [];

  const fPool = [...(p.fm || []), ...(p.elite_fm || [])];
  const cPool = [...(p.cm || []), ...(p.elite_cm || []), ...(p.temp_cm || [])];
  if (!fPool.length || !cPool.length) return 0;

  let bestEdps = 0;
  const bossDef = 180;
  const bossDps = 35;

  for (const fName of fPool) {
    const fm = fmByName.get(fName);
    if (!fm || !fm.duration) continue;
    const fDur = fm.duration / 1000;
    const fStab = types.includes(fm.type) ? 1.2 : 1.0;
    const fEff = fm.type === targetTypeEn ? 1.6 : 1.0;
    const fDmg = Math.floor(0.5 * (fm.power || 0) * (atk / bossDef) * fStab * fEff) + 1;
    const fEn = Math.max(1, Number(fm.energy_delta) || 6);

    for (const cName of cPool) {
      const cm = cmByName.get(cName);
      if (!cm || !cm.duration) continue;
      if (cm.type !== targetTypeEn) continue;
      const cDur = cm.duration / 1000;
      const cStab = types.includes(cm.type) ? 1.2 : 1.0;
      const isPlus = Boolean(cm.mega_temp || cName.endsWith('+'));
      const plusMult = (isPlus && hasSuperMax) ? 1.3 : 1.0;
      const cPower = (cm.power || 50) * plusMult;
      const cDmg = Math.floor(0.5 * cPower * (atk / bossDef) * cStab * 1.6) + 1;
      const cCost = Math.max(33, Math.abs(Number(cm.energy_delta) || 50));

      const fDps = fDmg / fDur;
      const fEps = fEn / fDur;
      const cDps = cDmg / cDur;
      const cEps = cCost / cDur;
      const dps = (fDps * cEps + cDps * fEps) / (cEps + fEps);
      const tdo = dps * ((hp * def) / (bossDps * 120));
      const edps = Math.pow(dps, 0.75) * Math.pow(Math.max(1, tdo), 0.25);
      if (edps > bestEdps) bestEdps = edps;
    }
  }
  return bestEdps;
}

function buildTypeRankings(pkmList, fmList, cmList) {
  const fmByName = new Map((fmList || []).map(m => [m.name, m]));
  const cmByName = new Map((cmList || []).map(m => [m.name, m]));
  const ranksByType = {};
  for (const typeEn of Object.keys(TYPE_EN_TO_DE)) {
    const scored = [];
    for (const p of pkmList || []) {
      const edps = computeBestTypeEdps(p, fmByName, cmByName, typeEn);
      if (edps > 0) scored.push({ key: pkmKey(p), edps });
    }
    scored.sort((a, b) => b.edps - a.edps);
    const rankMap = new Map();
    scored.forEach((s, idx) => rankMap.set(s.key, { rank: idx + 1, edps: s.edps }));
    ranksByType[typeEn] = rankMap;
  }
  return ranksByType;
}

function getBestTypeImpact(p, ranksBefore, ranksAfter) {
  const key = pkmKey(p);
  const candidateTypes = [...new Set([...(p.types || []), ...Object.keys(TYPE_EN_TO_DE)])];
  let best = null;
  for (const tEn of candidateTypes) {
    const after = ranksAfter[tEn]?.get(key);
    if (!after) continue;
    const before = ranksBefore[tEn]?.get(key);
    const tDe = TYPE_EN_TO_DE[tEn] || tEn;
    if (!before) {
      if (after.rank <= 30 && (!best || after.rank < best.toNum)) {
        best = {
          mode: 'PvE',
          scope: `${tDe}-Raid`,
          isNew: true,
          to: `#${after.rank}`,
          toNum: after.rank
        };
      }
    } else if (before.rank !== after.rank || Math.abs(after.edps - before.edps) / before.edps >= 0.03) {
      const delta = before.rank - after.rank;
      const pct = Math.round(((after.edps - before.edps) / before.edps) * 1000) / 10;
      if (after.rank <= 40 || Math.abs(delta) >= 3) {
        const score = (Math.abs(delta) * 2) + (after.rank <= 15 ? 25 : 0) + Math.abs(pct);
        if (!best || score > best.score) {
          best = {
            mode: 'PvE',
            scope: `${tDe}-Raid`,
            from: `#${before.rank}`,
            to: `#${after.rank}`,
            delta,
            extra: pct !== 0 ? `eDPS ${pct > 0 ? '+' : ''}${String(pct).replace('.', ',')}%` : undefined,
            toNum: after.rank,
            score
          };
        }
      }
    }
  }
  if (!best) return null;
  delete best.toNum;
  delete best.score;
  return best;
}

function findPvpRanksForPokemon(p, pvpRankTables) {
  const baseSlug = String(p.name || '')
    .toLowerCase()
    .replace(/^mega\s+/, '')
    .replace(/^primal\s+/, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  const form = String(p.form || 'Normal');
  const isMega = /mega|primal/i.test(form) || /^(mega|primal)\s/i.test(String(p.name || ''));
  const candidates = new Set();
  if (isMega) {
    const xyz = form.match(/^Mega([XYZ])$/i) || String(p.name || '').match(/\s+([XYZ])$/i);
    const suf = xyz ? `_${xyz[1].toLowerCase()}` : '';
    candidates.add(`${baseSlug.replace(/_[xyz]$/, '')}_mega${suf}`);
    candidates.add(`${baseSlug}_primal`);
  } else if (/Hisuian/i.test(form)) {
    candidates.add(`${baseSlug}_hisuian`);
  } else if (/Galarian/i.test(form)) {
    candidates.add(`${baseSlug}_galarian`);
  } else if (/Alolan/i.test(form)) {
    candidates.add(`${baseSlug}_alolan`);
  } else {
    candidates.add(baseSlug);
  }

  const hits = [];
  for (const tbl of pvpRankTables) {
    if (isMega && !tbl.isMega) continue;
    if (!isMega && tbl.isMega) continue;
    for (const sid of candidates) {
      const idx = tbl.bySpecies.get(sid);
      if (idx !== undefined && idx < 120) {
        hits.push({
          mode: 'PvP',
          scope: tbl.label,
          isNew: true,
          to: `#${idx + 1}`
        });
        break;
      }
    }
  }
  return hits.slice(0, 2);
}

async function main() {
  console.log('Fetching DialgaDex de.json and recent commits...');
  const [deLocale, commits, pvpMoveCommits, pvp1500, pvp2500, pvp10000, pvpMega1500] = await Promise.all([
    fetchJson('https://raw.githubusercontent.com/mgrann03/dialgadex/main/locales/pokedata/de.json'),
    fetchGithubApi('repos/mgrann03/pokemon-resources/commits?per_page=18'),
    fetchGithubApi('repos/pvpoke/pvpoke/commits?path=src/data/gamemaster/moves.json&per_page=6'),
    fetchJsonSafe('https://raw.githubusercontent.com/pvpoke/pvpoke/refs/heads/master/src/data/rankings/all/overall/rankings-1500.json'),
    fetchJsonSafe('https://raw.githubusercontent.com/pvpoke/pvpoke/refs/heads/master/src/data/rankings/all/overall/rankings-2500.json'),
    fetchJsonSafe('https://raw.githubusercontent.com/pvpoke/pvpoke/refs/heads/master/src/data/rankings/all/overall/rankings-10000.json'),
    fetchJsonSafe('https://raw.githubusercontent.com/pvpoke/pvpoke/refs/heads/master/src/data/rankings/mega/overall/rankings-1500.json')
  ]);
  if (!Array.isArray(commits) || !commits.length) {
    throw new Error('Could not fetch commits from mgrann03/pokemon-resources');
  }

  const toRankMap = (arr) => {
    const m = new Map();
    if (Array.isArray(arr)) arr.forEach((r, i) => { if (r?.speciesId) m.set(r.speciesId, i); });
    return m;
  };
  const pvpRankTables = [
    { label: 'Superliga', isMega: false, bySpecies: toRankMap(pvp1500), raw: Array.isArray(pvp1500) ? pvp1500 : [] },
    { label: 'Hyperliga', isMega: false, bySpecies: toRankMap(pvp2500), raw: Array.isArray(pvp2500) ? pvp2500 : [] },
    { label: 'Meisterliga', isMega: false, bySpecies: toRankMap(pvp10000), raw: Array.isArray(pvp10000) ? pvp10000 : [] },
    { label: 'Superliga Mega', isMega: true, bySpecies: toRankMap(pvpMega1500), raw: Array.isArray(pvpMega1500) ? pvpMega1500 : [] }
  ];

  const snapshotCache = new Map();
  async function loadSnapshot(sha) {
    if (snapshotCache.has(sha)) return snapshotCache.get(sha);
    const base = `https://raw.githubusercontent.com/mgrann03/pokemon-resources/${sha}`;
    const [pkm, fm, cm, manualRel] = await Promise.all([
      fetchJsonSafe(`${base}/pogo_pkm.json`),
      fetchJsonSafe(`${base}/pogo_fm.json`),
      fetchJsonSafe(`${base}/pogo_cm.json`),
      fetchJsonSafe(`${base}/pogo_pkm_manual_released.json`)
    ]);
    const snap = { pkm: pkm || [], fm: fm || [], cm: cm || [], manualRel: manualRel || [] };
    snapshotCache.set(sha, snap);
    return snap;
  }

  const entries = [];
  const skipRegex = /raid tier|fix wrong|typo|readme|workflow|revert|format/i;

  for (const c of commits.slice(0, 12)) {
    const msg = (c.commit?.message || '').split('\n')[0].trim();
    const parentSha = c.parents?.[0]?.sha;
    if (!parentSha || skipRegex.test(msg)) continue;

    const dateIso = c.commit?.committer?.date || c.commit?.author?.date || new Date().toISOString();
    const dateDe = formatDateDE(dateIso);
    const [after, before] = await Promise.all([loadSnapshot(c.sha), loadSnapshot(parentSha)]);
    if (!after.pkm.length || !before.pkm.length) continue;

    const moveMap = buildMoveDeMap(after.fm, after.cm, deLocale);
    const beforePkmMap = new Map(before.pkm.map(p => [pkmKey(p), p]));
    const beforeFmMap = new Map(before.fm.map(m => [m.name, m]));
    const beforeCmMap = new Map(before.cm.map(m => [m.name, m]));
    const afterCmMap = new Map(after.cm.map(m => [m.name, m]));

    let ranksBefore = null;
    let ranksAfter = null;
    const ensureRanks = () => {
      if (!ranksBefore) ranksBefore = buildTypeRankings(before.pkm, before.fm, before.cm);
      if (!ranksAfter) ranksAfter = buildTypeRankings(after.pkm, after.fm, after.cm);
    };

    // 1. Mega-Level 4 Unlocks (neu in temp_cm)
    for (const p of after.pkm) {
      const prev = beforePkmMap.get(pkmKey(p));
      const newTemp = (p.temp_cm || []).filter(m => !(prev?.temp_cm || []).includes(m));
      if (!newTemp.length) continue;
      ensureRanks();
      const plusEn = newTemp[0];
      const plusDe = moveDe(plusEn, moveMap);
      const cmObj = afterCmMap.get(plusEn);
      const pNameDe = buildPokemonDisplayDe(p, deLocale);
      const typesDe = (p.types || ['Normal']).map(t => TYPE_EN_TO_DE[t] || t);
      const pveImpact = getBestTypeImpact(p, ranksBefore, ranksAfter);
      const pvpImpacts = findPvpRanksForPokemon(p, pvpRankTables);
      const impacts = [pveImpact, ...pvpImpacts].filter(Boolean);

      entries.push({
        id: `${c.sha.slice(0, 7)}-mega4-${p.id}-${p.form || 'm'}`,
        date: dateDe,
        isoDate: dateIso,
        patch: msg,
        cat: 'mega4',
        title: pNameDe,
        subtitle: `#${String(p.id).padStart(4, '0')} • ${typesDe.join(' / ')}`,
        summary: `Super-Max (Mega-Level 4) freigeschaltet mit exklusiver Plus-Attacke ${plusDe}.`,
        pokemon: { dex: p.id, id: inferPokemonId(p), name: pNameDe, types: typesDe, mode: 'mega', badge: 'Lv.4' },
        chips: [
          { label: plusDe, tone: 'sky' },
          ...(cmObj ? [{ label: `Raid ${Math.round(cmObj.power)} • ${(cmObj.duration / 1000).toFixed(1).replace('.', ',')}s`, tone: 'neutral' }] : [])
        ],
        impacts
      });
    }

    // 2. Move-Balance-Änderungen (Power / Duration / Energy auf bestehenden Attacken)
    for (const cm of after.cm) {
      const prev = beforeCmMap.get(cm.name);
      if (!prev) continue;
      if (prev.power === cm.power && prev.duration === cm.duration && prev.energy_delta === cm.energy_delta) continue;
      const mDe = moveDe(cm.name, moveMap);
      const typeDe = TYPE_EN_TO_DE[cm.type] || cm.type;
      const isBuff = (cm.power || 0) >= (prev.power || 0);
      const diffPct = prev.power ? Math.round(((cm.power - prev.power) / prev.power) * 100) : 0;
      const users = after.pkm.filter(p => p.released && [...(p.cm || []), ...(p.elite_cm || []), ...(p.temp_cm || [])].includes(cm.name));
      ensureRanks();
      const impacts = [];
      let mainPokemon = null;
      for (const u of users.slice(0, 5)) {
        const imp = getBestTypeImpact(u, ranksBefore, ranksAfter);
        if (imp) {
          imp.scope = `${buildPokemonDisplayDe(u, deLocale)} • ${imp.scope}`;
          impacts.push(imp);
        }
        if (!mainPokemon) {
          const isMega = /mega|primal/i.test(String(u.form || ''));
          mainPokemon = {
            dex: u.id,
            id: inferPokemonId(u),
            name: buildPokemonDisplayDe(u, deLocale),
            types: (u.types || [cm.type]).map(t => TYPE_EN_TO_DE[t] || t),
            mode: isMega ? 'mega' : 'normal',
            badge: (isMega && u.temp_cm?.length) ? 'Lv.4' : `#${String(u.id).padStart(4, '0')}`
          };
        }
      }
      entries.push({
        id: `${c.sha.slice(0, 7)}-cm-${cm.id}`,
        date: dateDe,
        isoDate: dateIso,
        patch: msg,
        cat: 'balance',
        title: `${mDe}${mainPokemon ? ` (${mainPokemon.name})` : ''}`,
        subtitle: `${typeDe} • ${cm.mega_temp ? 'Plus-Lade-Attacke' : 'Lade-Attacke'}`,
        summary: isBuff ? 'Raid-Werte im GameMaster verstärkt.' : 'Raid-Werte im GameMaster angepasst.',
        pokemon: mainPokemon,
        moveType: !mainPokemon ? typeDe : undefined,
        diff: prev.power !== cm.power ? {
          metric: 'Raid-Stärke',
          from: String(Math.round(prev.power)),
          to: String(Math.round(cm.power)),
          delta: `${diffPct > 0 ? '+' : ''}${diffPct}%`
        } : undefined,
        chips: [{ label: isBuff ? 'Buff' : 'Anpassung', tone: isBuff ? 'emerald' : 'amber' }],
        impacts: impacts.slice(0, 2)
      });
    }

    // 3. Neue Attacken (Fast & Charged, ohne mega_temp)
    for (const fm of after.fm) {
      if (beforeFmMap.has(fm.name)) continue;
      const mDe = moveDe(fm.name, moveMap);
      const typeDe = TYPE_EN_TO_DE[fm.type] || fm.type;
      entries.push({
        id: `${c.sha.slice(0, 7)}-newfm-${fm.id}`,
        date: dateDe,
        isoDate: dateIso,
        patch: msg,
        cat: 'newmove',
        title: mDe,
        subtitle: `${typeDe} • Sofort-Attacke`,
        summary: 'Neue Sofort-Attacke im GameMaster eingetragen.',
        moveType: typeDe,
        chips: [
          { label: `${Math.round(fm.power || 0)} Stärke`, tone: 'neutral' },
          { label: `${Math.abs(Math.round(fm.energy_delta || 0))} Energie`, tone: 'emerald' },
          { label: `${((fm.duration || 1000) / 1000).toFixed(1).replace('.', ',')}s`, tone: 'neutral' }
        ],
        impacts: []
      });
    }
    for (const cm of after.cm) {
      if (beforeCmMap.has(cm.name) || cm.mega_temp) continue;
      const mDe = moveDe(cm.name, moveMap);
      const typeDe = TYPE_EN_TO_DE[cm.type] || cm.type;
      entries.push({
        id: `${c.sha.slice(0, 7)}-newcm-${cm.id}`,
        date: dateDe,
        isoDate: dateIso,
        patch: msg,
        cat: 'newmove',
        title: mDe,
        subtitle: `${typeDe} • Lade-Attacke`,
        summary: 'Neue Lade-Attacke im GameMaster eingetragen.',
        moveType: typeDe,
        chips: [
          { label: `Raid ${Math.round(cm.power || 0)}`, tone: 'neutral' },
          { label: `${Math.abs(Math.round(cm.energy_delta || 50))} Energie`, tone: 'sky' },
          { label: `${((cm.duration || 2000) / 1000).toFixed(1).replace('.', ',')}s`, tone: 'neutral' }
        ],
        impacts: []
      });
    }

    // 4. Neue Pokémon-Releases (neu erschienen oder released: false -> true, inkl. pogo_pkm_manual_released.json)
    const newlyReleased = [];
    const seenRelKeys = new Set();
    for (const p of after.pkm) {
      if (!p.released) continue;
      if (/^(20\d\d|Costume|Event|Fall|Winter|Spring|Summer|Halloween|Holiday|Party)/i.test(String(p.form || ''))) continue;
      const prev = beforePkmMap.get(pkmKey(p));
      if (!prev || !prev.released) {
        newlyReleased.push(p);
        seenRelKeys.add(pkmKey(p));
      }
    }
    const beforeManualRelKeys = new Set((before.manualRel || []).filter(r => r.released).map(r => pkmKey(r)));
    for (const mr of after.manualRel || []) {
      if (!mr.released) continue;
      const k = pkmKey(mr);
      if (beforeManualRelKeys.has(k) || seenRelKeys.has(k)) continue;
      const fullObj = after.pkm.find(p => pkmKey(p) === k) || mr;
      newlyReleased.push(fullObj);
      seenRelKeys.add(k);
    }
    for (const p of newlyReleased.slice(0, 4)) {
      // Vermeide Duplikat wenn Mega gerade schon als Mega Lv.4 Unlock gelistet wurde
      const isMega = /mega|primal/i.test(String(p.form || ''));
      if (isMega && entries.some(e => e.id === `${c.sha.slice(0, 7)}-mega4-${p.id}-${p.form || 'm'}`)) continue;
      ensureRanks();
      const pNameDe = buildPokemonDisplayDe(p, deLocale);
      const typesDe = (p.types || ['Normal']).map(t => TYPE_EN_TO_DE[t] || t);
      const pveImpact = getBestTypeImpact(p, ranksBefore, ranksAfter);
      const pvpImpacts = findPvpRanksForPokemon(p, pvpRankTables);
      entries.push({
        id: `${c.sha.slice(0, 7)}-rel-${p.id}-${p.form || 'n'}`,
        date: dateDe,
        isoDate: dateIso,
        patch: msg,
        cat: 'release',
        title: pNameDe,
        subtitle: `#${String(p.id).padStart(4, '0')} • ${typesDe.join(' / ')}`,
        summary: 'Neu in Pokémon GO veröffentlicht.',
        pokemon: { dex: p.id, id: inferPokemonId(p), name: pNameDe, types: typesDe, mode: isMega ? 'mega' : 'normal', badge: 'NEU' },
        chips: [{ label: 'Release', tone: 'emerald' }],
        impacts: [pveImpact, ...pvpImpacts].filter(Boolean)
      });
    }

    // 5. Movepool-Updates (Pokémon mit neu hinzugefügten Attacken)
    const movepoolChanges = [];
    for (const p of after.pkm) {
      if (!p.released) continue;
      const prev = beforePkmMap.get(pkmKey(p));
      if (!prev || !prev.released) continue;
      const addedFm = (p.fm || []).filter(m => !(prev.fm || []).includes(m));
      const addedCm = (p.cm || []).filter(m => !(prev.cm || []).includes(m));
      const addedEliteFm = (p.elite_fm || []).filter(m => !(prev.elite_fm || []).includes(m));
      const addedEliteCm = (p.elite_cm || []).filter(m => !(prev.elite_cm || []).includes(m));
      const allAdded = [
        ...addedFm.map(m => moveDe(m, moveMap)),
        ...addedCm.map(m => moveDe(m, moveMap)),
        ...addedEliteFm.map(m => `${moveDe(m, moveMap)}*`),
        ...addedEliteCm.map(m => `${moveDe(m, moveMap)}*`)
      ];
      if (allAdded.length > 0) {
        movepoolChanges.push({ p, allAdded });
      }
    }

    if (movepoolChanges.length === 1) {
      const { p, allAdded } = movepoolChanges[0];
      ensureRanks();
      const pNameDe = buildPokemonDisplayDe(p, deLocale);
      const typesDe = (p.types || ['Normal']).map(t => TYPE_EN_TO_DE[t] || t);
      const isMega = /mega|primal/i.test(String(p.form || ''));
      const pveImpact = getBestTypeImpact(p, ranksBefore, ranksAfter);
      const pvpImpacts = findPvpRanksForPokemon(p, pvpRankTables);
      entries.push({
        id: `${c.sha.slice(0, 7)}-mp-${p.id}`,
        date: dateDe,
        isoDate: dateIso,
        patch: msg,
        cat: allAdded.some(m => m.endsWith('*')) ? 'newmove' : 'balance',
        title: `${allAdded[0]} (${pNameDe})`,
        subtitle: `#${String(p.id).padStart(4, '0')} • ${typesDe.join(' / ')}`,
        summary: `${pNameDe} erhält ${allAdded.join(', ')} im Movepool.`,
        pokemon: { dex: p.id, id: inferPokemonId(p), name: pNameDe, types: typesDe, mode: isMega ? 'mega' : 'normal', badge: `#${String(p.id).padStart(4, '0')}` },
        chips: allAdded.map(m => ({ label: `+ ${m}`, tone: m.endsWith('*') ? 'amber' : 'sky' })),
        impacts: [pveImpact, ...pvpImpacts].filter(Boolean)
      });
    } else if (movepoolChanges.length > 1) {
      ensureRanks();
      // Bevorzuge Pokémon mit echtem PvE-Ranking-Delta oder bekannte Meta-Pokémon
      const enriched = movepoolChanges.map(item => {
        const pveImpact = getBestTypeImpact(item.p, ranksBefore, ranksAfter);
        const pvpHits = findPvpRanksForPokemon(item.p, pvpRankTables);
        const pveRankNum = pveImpact ? Number(String(pveImpact.to || '').replace('#', '')) || 999 : 999;
        const pvpRankNum = pvpHits[0] ? Number(String(pvpHits[0].to || '').replace('#', '')) || 999 : 999;
        const metaScore = (pveRankNum <= 35 ? (100 - pveRankNum) : 0) + (pvpRankNum <= 100 ? (110 - pvpRankNum) : 0);
        return {
          ...item,
          pNameDe: buildPokemonDisplayDe(item.p, deLocale),
          typesDe: (item.p.types || ['Normal']).map(t => TYPE_EN_TO_DE[t] || t),
          pveImpact: pveRankNum <= 45 ? pveImpact : null,
          pvpHit: pvpHits[0] || null,
          metaScore
        };
      });
      enriched.sort((a, b) => b.metaScore - a.metaScore);
      const topItems = enriched.slice(0, 2);
      const impacts = [];
      for (const x of enriched) {
        if (impacts.length >= 3) break;
        if (x.pveImpact) {
          impacts.push({ ...x.pveImpact, scope: `${x.pNameDe} • ${x.pveImpact.scope}` });
        } else if (x.pvpHit) {
          impacts.push({ ...x.pvpHit, scope: `${x.pNameDe} • ${x.pvpHit.scope}` });
        }
      }
      entries.push({
        id: `${c.sha.slice(0, 7)}-mp-batch`,
        date: dateDe,
        isoDate: dateIso,
        patch: msg,
        cat: 'balance',
        title: msg,
        subtitle: `${movepoolChanges.length} Pokémon mit neuen Attacken`,
        summary: `Movepool-Update für ${movepoolChanges.length} Pokémon (u. a. ${enriched.slice(0, 3).map(x => `${x.pNameDe} +${x.allAdded[0]}`).join(', ')}).`,
        multiPokemon: topItems.map(x => ({
          dex: x.p.id,
          id: inferPokemonId(x.p),
          name: x.pNameDe,
          types: x.typesDe,
          mode: /mega|primal/i.test(String(x.p.form || '')) ? 'mega' : 'normal'
        })),
        chips: enriched.slice(0, 3).map(x => ({ label: `${x.pNameDe} +${x.allAdded[0]}`, tone: 'emerald' })),
        impacts
      });
    }
  }

  // 6. PvPoke PvP-Attacken-Balance (Power-/Energie-Änderungen in src/data/gamemaster/moves.json)
  if (Array.isArray(pvpMoveCommits) && pvpMoveCommits.length > 0) {
    const latestSnap = commits[0]?.sha ? await loadSnapshot(commits[0].sha) : { fm: [], cm: [] };
    const globalMoveMap = buildMoveDeMap(latestSnap.fm, latestSnap.cm, deLocale);
    const pvpMovesCache = new Map();
    const loadPvpMoves = async (sha) => {
      if (pvpMovesCache.has(sha)) return pvpMovesCache.get(sha);
      const arr = await fetchJsonSafe(`https://raw.githubusercontent.com/pvpoke/pvpoke/${sha}/src/data/gamemaster/moves.json`);
      const m = new Map((Array.isArray(arr) ? arr : []).map(x => [x.moveId, x]));
      pvpMovesCache.set(sha, m);
      return m;
    };

    for (const c of pvpMoveCommits.slice(0, 5)) {
      const parentSha = c.parents?.[0]?.sha;
      const msg = (c.commit?.message || '').split('\n')[0].trim();
      if (!parentSha || /metadata|readme|typo/i.test(msg)) continue;
      const [afterM, beforeM] = await Promise.all([loadPvpMoves(c.sha), loadPvpMoves(parentSha)]);
      if (!afterM.size || !beforeM.size) continue;

      const dateIso = c.commit?.committer?.date || c.commit?.author?.date || new Date().toISOString();
      const dateDe = formatDateDE(dateIso);
      const changedMoves = [];
      for (const [mid, m] of afterM.entries()) {
        const prev = beforeM.get(mid);
        if (!prev) continue;
        if (prev.power === m.power && prev.energy === m.energy && prev.energyGain === m.energyGain) continue;
        changedMoves.push({ prev, cur: m });
      }
      if (!changedMoves.length) continue;

      // Zeige bis zu 5 wichtigste PvP-Balance-Änderungen pro Commit
      for (const { prev, cur } of changedMoves.slice(0, 5)) {
        const mDe = moveDe(cur.name, globalMoveMap);
        const typeCap = cur.type ? (cur.type.charAt(0).toUpperCase() + cur.type.slice(1).toLowerCase()) : 'Normal';
        const typeDe = TYPE_EN_TO_DE[typeCap] || typeCap;
        let diff = null;
        let isBuff = true;
        if (prev.power !== cur.power) {
          const pct = prev.power ? Math.round(((cur.power - prev.power) / prev.power) * 100) : 0;
          isBuff = cur.power > prev.power;
          diff = { metric: 'PvP-Stärke', from: String(prev.power), to: String(cur.power), delta: `${pct > 0 ? '+' : ''}${pct}%` };
        } else if (prev.energy !== cur.energy && cur.energy > 0) {
          const d = cur.energy - prev.energy;
          isBuff = d < 0;
          diff = { metric: 'PvP-Energie', from: `${prev.energy}E`, to: `${cur.energy}E`, delta: `${d > 0 ? '+' : ''}${d}E` };
        } else if (prev.energyGain !== cur.energyGain) {
          const d = cur.energyGain - prev.energyGain;
          isBuff = d > 0;
          diff = { metric: 'PvP-Energiegewinn', from: `+${prev.energyGain}`, to: `+${cur.energyGain}`, delta: `${d > 0 ? '+' : ''}${d}` };
        }

        // Finde Top-PvP-Nutzer dieser Attacke
        const impacts = [];
        let topUserPkm = null;
        for (const tbl of pvpRankTables) {
          if (tbl.isMega || impacts.length >= 2) continue;
          const hitIdx = tbl.raw.findIndex(r => Array.isArray(r.moveset) && r.moveset.includes(cur.moveId));
          if (hitIdx >= 0 && hitIdx < 120) {
            const r = tbl.raw[hitIdx];
            const cleanBase = String(r.speciesName || r.speciesId || '').replace(/\s*\(Shadow\)/i, '').trim();
            const matchPkm = latestSnap.pkm.find(p => p.name?.toLowerCase() === cleanBase.toLowerCase() && p.form === 'Normal')
              || latestSnap.pkm.find(p => p.name?.toLowerCase() === cleanBase.toLowerCase());
            const pNameDe = matchPkm ? buildPokemonDisplayDe(matchPkm, deLocale) : cleanBase;
            impacts.push({ mode: 'PvP', scope: `${pNameDe} • ${tbl.label}`, isNew: true, to: `#${hitIdx + 1}` });
            if (!topUserPkm && matchPkm) {
              topUserPkm = {
                dex: matchPkm.id,
                id: inferPokemonId(matchPkm),
                name: pNameDe,
                types: (matchPkm.types || [typeCap]).map(t => TYPE_EN_TO_DE[t] || t),
                mode: 'normal',
                badge: `#${String(matchPkm.id).padStart(4, '0')}`
              };
            }
          }
        }

        entries.push({
          id: `pvp-${c.sha.slice(0, 7)}-${cur.moveId}`,
          date: dateDe,
          isoDate: dateIso,
          patch: 'PvP-Attacken-Rebalance',
          cat: 'balance',
          title: `${mDe} (PvP-Rebalance)`,
          subtitle: `${typeDe} • ${cur.energy > 0 ? 'Lade-Attacke' : 'Sofort-Attacke'}`,
          summary: isBuff
            ? 'PvP-Werte in der GO-Kampfliga verstärkt.'
            : 'PvP-Werte in der GO-Kampfliga abgeschwächt.',
          pokemon: topUserPkm || undefined,
          moveType: !topUserPkm ? typeDe : undefined,
          diff: diff || undefined,
          chips: [{ label: isBuff ? 'PvP-Buff' : 'PvP-Nerf', tone: isBuff ? 'emerald' : 'amber' }],
          impacts
        });
      }
    }
  }

  // Deduplizieren und chronologisch absteigend sortieren (neueste zuerst)
  const seen = new Set();
  const cleanEntries = entries
    .filter(e => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return true;
    })
    .sort((a, b) => String(b.isoDate || '').localeCompare(String(a.isoDate || '')))
    .slice(0, 28);

  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'mgrann03/pokemon-resources + pvpoke',
    entries: cleanEntries
  };

  await fs.writeFile(OUT_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`Wrote ${cleanEntries.length} changelog entries to ${OUT_FILE}`);
}

main().catch(err => {
  console.error('Changelog generation failed:', err);
  process.exit(1);
});
