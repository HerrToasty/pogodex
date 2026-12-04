#!/usr/bin/env node
/**
 * Scrapes detailed event info (Wild Spawns, Raid Bosses, Event Egg Pools,
 * Free vs. Deluxe-Pass/Ticket Bonuses, Research) for active & upcoming Pokémon GO
 * events from LeekDuck (indexed via ScrapedDuck events.min.json) and writes
 * compact data/event-details.json for the static GitHub Pages frontend.
 */
import fs from 'node:fs';
import path from 'node:path';

const SCRAPEDDUCK_EVENTS_URL = 'https://raw.githubusercontent.com/bigfoott/ScrapedDuck/data/events.min.json';
const OUT_PATH = path.resolve(process.cwd(), 'data/event-details.json');
const MAX_EVENTS = 80;
const CONCURRENCY = 4;

const DELUXE_RE = /\b(deluxe|ticket|paid|pass\s*deluxe|go\s*pass|add-?on|premium|web\s*store|usd|\$\d|€\d|paid\s+timed)\b/i;
const RARE_RE = /\b(if you['’]?re lucky|rare|rarer|uncommon)\b/i;

function decodeHtml(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripTags(html) {
  return decodeHtml(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractDexFromImage(imgUrl) {
  const s = String(imgUrl || '');
  const m =
    s.match(/pokemon_icon_(\d{3,4})/i) ||
    s.match(/\/pm(\d{1,4})(?:[._-]|$)/i) ||
    s.match(/\/(\d{1,4})\.png/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 && n <= 1200 ? n : null;
}

function normalizeTierLabel(heading) {
  const h = String(heading || '').toLowerCase();
  if (/gigantamax|g-?max/.test(h)) return 'G-Max';
  if (/dynamax|max\s*battle/.test(h)) return 'Dyna';
  if (/shadow/.test(h)) return 'Crypto';
  if (/mega|primal/.test(h)) return 'Mega';
  if (/five-?star|5-?star|\b5★/.test(h)) return '5★';
  if (/four-?star|4-?star|\b4★/.test(h)) return '4★';
  if (/three-?star|3-?star|\b3★/.test(h)) return '3★';
  if (/two-?star|2-?star|\b2★/.test(h)) return '2★';
  if (/one-?star|1-?star|\b1★/.test(h)) return '1★';
  return 'Raids';
}

function normalizeEggLabel(heading) {
  const m = String(heading || '').match(/(\d+)\s*km/i);
  if (m) return `${m[1]} km`;
  if (/adventure\s*sync/i.test(heading || '')) return 'AS-Eier';
  return 'Event-Eier';
}

function dedupeByName(list) {
  const seen = new Map();
  for (const item of list) {
    if (!item || !item.name) continue;
    const key = `${item.dex || ''}|${item.name.toLowerCase()}`;
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, item);
    } else {
      if (item.canBeShiny) prev.canBeShiny = true;
      if (item.rare && !prev.rare) prev.rare = true;
      if (!prev.dex && item.dex) prev.dex = item.dex;
    }
  }
  return Array.from(seen.values());
}

function dedupeStrings(arr) {
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const clean = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 4) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function parsePokemonItems(blockHtml, isRareDefault = false) {
  const items = [];
  // LeekDuck renders .pkmn-list-item as <li> (and .pkmn-name as <div> or <p>)
  const parts = String(blockHtml || '').split(/<(?:li|div)[^>]*class="[^"]*\bpkmn-list-item\b[^"]*"[^>]*>/i);
  for (let i = 1; i < parts.length; i++) {
    const inner = parts[i].split(/<\/li>|<ul\b|<h[234]\b/i)[0];
    const nameM = inner.match(/<(?:div|p|span)[^>]*class="[^"]*\bpkmn-name\b[^"]*"[^>]*>([\s\S]*?)<\/(?:div|p|span)>/i);
    const name = stripTags(nameM ? nameM[1] : '');
    if (!name) continue;
    const imgM =
      inner.match(/class="[^"]*\bpkmn-list-img\b[^"]*"[^>]*>[\s\S]*?<img[^>]*src="([^"]+)"/i) ||
      inner.match(/<img[^>]*class="[^"]*\bpkmn-img\b[^"]*"[^>]*src="([^"]+)"/i) ||
      inner.match(/<img[^>]*src="([^"]*pokemon_icons[^"]*)"/i);
    const dex = extractDexFromImage(imgM ? imgM[1] : '');
    const canBeShiny = /shiny-icon|shiny_icon/i.test(inner);
    const rare = isRareDefault || /\*/.test(name);
    items.push({
      name: name.replace(/\*+$/, '').trim(),
      dex,
      canBeShiny,
      ...(rare ? { rare: true } : {})
    });
  }
  return items;
}

function parseLeekDuckHtml(html) {
  const result = {
    freeBonuses: [],
    deluxeBonuses: [],
    spawns: [],
    raids: [],
    eggs: [],
    research: []
  };
  if (!html || typeof html !== 'string') return result;

  // Split by LeekDuck h2 event-section-header blocks
  const h2Re = /<h2[^>]*class="[^"]*event-section-header[^"]*"[^>]*>([\s\S]*?)<\/h2>/gi;
  const headers = [];
  let hm;
  while ((hm = h2Re.exec(html)) !== null) {
    const idM = hm[0].match(/\bid="([^"]+)"/i);
    headers.push({
      id: (idM ? idM[1] : '').toLowerCase(),
      title: stripTags(hm[1]),
      start: hm.index + hm[0].length,
      tagStart: hm.index
    });
  }

  for (let i = 0; i < headers.length; i++) {
    const sec = headers[i];
    const end = i + 1 < headers.length ? headers[i + 1].tagStart : html.length;
    const body = html.slice(sec.start, end);
    const secKey = `${sec.id} ${sec.title}`.toLowerCase();

    // Split sub-blocks by h3/h4 headings inside this section
    const subRe = /<h[34][^>]*>([\s\S]*?)<\/h[34]>/gi;
    const subs = [];
    let sm;
    while ((sm = subRe.exec(body)) !== null) {
      subs.push({ title: stripTags(sm[1]), start: sm.index + sm[0].length, tagStart: sm.index });
    }
    const chunks = subs.length > 0
      ? [
          { title: sec.title, html: body.slice(0, subs[0].tagStart) },
          ...subs.map((s, idx) => ({
            title: s.title,
            html: body.slice(s.start, idx + 1 < subs.length ? subs[idx + 1].tagStart : body.length)
          }))
        ]
      : [{ title: sec.title, html: body }];

    if (/spawn|wild|incense|lure/.test(secKey) && !/raid|egg/.test(secKey)) {
      for (const ch of chunks) {
        const isRare = RARE_RE.test(ch.title) || RARE_RE.test(ch.html.slice(0, 260));
        result.spawns.push(...parsePokemonItems(ch.html, isRare));
      }
    } else if (/raid|max-?battle|dynamax|gigantamax/.test(secKey)) {
      for (const ch of chunks) {
        const list = dedupeByName(parsePokemonItems(ch.html, false));
        if (list.length > 0) {
          const tier = normalizeTierLabel(ch.title || sec.title);
          const existing = result.raids.find(r => r.tier === tier);
          if (existing) existing.pokemon = dedupeByName([...existing.pokemon, ...list]);
          else result.raids.push({ tier, pokemon: list });
        }
      }
    } else if (/egg/.test(secKey)) {
      for (const ch of chunks) {
        const list = dedupeByName(parsePokemonItems(ch.html, false));
        if (list.length > 0) {
          const dist = normalizeEggLabel(ch.title || sec.title);
          const existing = result.eggs.find(e => e.dist === dist);
          if (existing) existing.pokemon = dedupeByName([...existing.pokemon, ...list]);
          else result.eggs.push({ dist, pokemon: list });
        }
      }
    } else if (/bonus|ticket|pass|deluxe|add-?on|feature/.test(secKey)) {
      for (const ch of chunks) {
        const isDeluxe = DELUXE_RE.test(sec.title) || DELUXE_RE.test(ch.title);
        const found = [];
        // LeekDuck bonus-item cards
        const bRe = /<div[^>]*class="[^"]*bonus-text[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
        let bm;
        while ((bm = bRe.exec(ch.html)) !== null) {
          const txt = stripTags(bm[1]);
          if (txt) found.push(txt);
        }
        // Fallback: plain list items (excluding pkmn-list-item)
        if (found.length === 0) {
          const liRe = /<li(?![^>]*pkmn-list-item)[^>]*>([\s\S]*?)<\/li>/gi;
          let lm;
          while ((lm = liRe.exec(ch.html)) !== null) {
            const txt = stripTags(lm[1]);
            if (txt && txt.length <= 220) found.push(txt);
          }
        }
        for (const txt of found) {
          if (isDeluxe || DELUXE_RE.test(txt)) result.deluxeBonuses.push(txt);
          else result.freeBonuses.push(txt);
        }
      }
    } else if (/research/.test(secKey)) {
      for (const ch of chunks) {
        const isDeluxe = DELUXE_RE.test(ch.title) || DELUXE_RE.test(sec.title);
        const pRe = /<li(?![^>]*pkmn-list-item)[^>]*>([\s\S]*?)<\/li>/gi;
        let pm;
        while ((pm = pRe.exec(ch.html)) !== null) {
          const txt = stripTags(pm[1]);
          if (txt && txt.length >= 6 && txt.length <= 180) {
            if (isDeluxe) result.deluxeBonuses.push(txt);
            else result.research.push(txt);
          }
        }
      }
    }
  }

  result.freeBonuses = dedupeStrings(result.freeBonuses).slice(0, 12);
  result.deluxeBonuses = dedupeStrings(result.deluxeBonuses).slice(0, 12);
  result.spawns = dedupeByName(result.spawns).slice(0, 24);
  result.research = dedupeStrings(result.research).slice(0, 10);
  return result;
}

function mergeScrapedDuckExtra(ev, parsed) {
  const extra = ev?.extraData || {};
  if (extra.spotlight) {
    if (extra.spotlight.bonus) parsed.freeBonuses.unshift(extra.spotlight.bonus);
    if (extra.spotlight.name) {
      parsed.spawns.unshift({
        name: extra.spotlight.name,
        dex: extractDexFromImage(extra.spotlight.image),
        canBeShiny: Boolean(extra.spotlight.canBeShiny)
      });
    }
    if (Array.isArray(extra.spotlight.list)) {
      for (const s of extra.spotlight.list) {
        if (s?.name) {
          parsed.spawns.push({
            name: s.name,
            dex: extractDexFromImage(s.image),
            canBeShiny: Boolean(s.canBeShiny)
          });
        }
      }
    }
  }
  if (extra.communityday) {
    const cd = extra.communityday;
    if (Array.isArray(cd.bonuses)) {
      for (const b of cd.bonuses) {
        const txt = b?.text || b;
        if (txt) {
          if (DELUXE_RE.test(txt)) parsed.deluxeBonuses.push(txt);
          else parsed.freeBonuses.push(txt);
        }
      }
    }
    if (Array.isArray(cd.spawns)) {
      for (const sp of cd.spawns) {
        if (sp?.name) {
          parsed.spawns.push({
            name: sp.name,
            dex: extractDexFromImage(sp.image),
            canBeShiny: true
          });
        }
      }
    }
    if (Array.isArray(cd.specialresearch)) {
      for (const sr of cd.specialresearch) {
        if (sr?.name) parsed.research.push(sr.name);
      }
    }
  }
  if (extra.raidbattles && Array.isArray(extra.raidbattles.bosses) && extra.raidbattles.bosses.length > 0) {
    const list = extra.raidbattles.bosses
      .filter(b => b?.name)
      .map(b => ({
        name: b.name,
        dex: extractDexFromImage(b.image),
        canBeShiny: Boolean(b.canBeShiny)
      }));
    if (list.length > 0 && parsed.raids.length === 0) {
      parsed.raids.push({ tier: 'Raids', pokemon: dedupeByName(list) });
    }
  }

  parsed.freeBonuses = dedupeStrings(parsed.freeBonuses).slice(0, 12);
  parsed.deluxeBonuses = dedupeStrings(parsed.deluxeBonuses).slice(0, 12);
  parsed.spawns = dedupeByName(parsed.spawns).slice(0, 24);
  parsed.research = dedupeStrings(parsed.research).slice(0, 10);
  return parsed;
}

async function fetchTextWithTimeout(url, timeoutMs = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'PoGO-Dex-EventSync/1.0 (+https://github.com/HerrToasty/pogodex)' }
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const localEventsArg = process.argv[2];
  let rawEvents = [];
  if (localEventsArg && fs.existsSync(localEventsArg)) {
    rawEvents = JSON.parse(fs.readFileSync(localEventsArg, 'utf8'));
  } else {
    const txt = await fetchTextWithTimeout(SCRAPEDDUCK_EVENTS_URL, 12000);
    if (!txt) {
      console.error('Failed to fetch ScrapedDuck events.min.json');
      process.exit(1);
    }
    rawEvents = JSON.parse(txt);
  }

  const now = Date.now();
  const cutoffPast = now - 24 * 60 * 60 * 1000;
  const candidates = rawEvents
    .filter(ev => {
      const endMs = Date.parse(ev.end || '');
      return !Number.isFinite(endMs) || endMs >= cutoffPast;
    })
    .slice(0, MAX_EVENTS);

  const eventsMap = {};
  let scrapedOk = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < candidates.length) {
      const ev = candidates[cursor++];
      const id = ev.eventID || ev.name;
      if (!id) continue;
      let parsed = {
        freeBonuses: [],
        deluxeBonuses: [],
        spawns: [],
        raids: [],
        eggs: [],
        research: []
      };
      if (ev.link && /^https:\/\/leekduck\.com\/events\//i.test(ev.link)) {
        const html = await fetchTextWithTimeout(ev.link, 9000);
        if (html) {
          parsed = parseLeekDuckHtml(html);
          scrapedOk++;
        }
      }
      parsed = mergeScrapedDuckExtra(ev, parsed);
      const hasAny =
        parsed.freeBonuses.length > 0 ||
        parsed.deluxeBonuses.length > 0 ||
        parsed.spawns.length > 0 ||
        parsed.raids.length > 0 ||
        parsed.eggs.length > 0 ||
        parsed.research.length > 0;
      if (hasAny) {
        eventsMap[id] = parsed;
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  const payload = {
    updatedAt: new Date().toISOString(),
    source: 'leekduck+scrapedduck',
    count: Object.keys(eventsMap).length,
    events: eventsMap
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`Wrote ${payload.count} event details (${scrapedOk} LeekDuck pages parsed) -> ${OUT_PATH}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
