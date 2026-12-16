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
const MAX_EVENTS = 150;
const CONCURRENCY = 4;

const DELUXE_RE = /\b(deluxe|ticket(?:ed)?|paid|pass\s*deluxe|go\s*pass\s*deluxe|add-?on|premium(?!\s*[- ]?(?:battle|kampf|raid)\s*[- ]?pass)|web\s*store|usd|\$\d|€\d|paid\s+timed)\b/i;
const PASS_TASK_PTS_RE = /\b\d+\s*(?:PTS|Pkt\.?)\b/i;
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
      if (item.hasSpecialBackground) prev.hasSpecialBackground = true;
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

const EN_WEEKDAY_DE = {
  monday: 'Montag',
  tuesday: 'Dienstag',
  wednesday: 'Mittwoch',
  thursday: 'Donnerstag',
  friday: 'Freitag',
  saturday: 'Samstag',
  sunday: 'Sonntag'
};

const EN_MONTH_NUM = {
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12
};

function to24hTimeStr(hRaw, mRaw, ampmRaw) {
  let h = Number(hRaw);
  const m = Number(mRaw || 0);
  const ampm = String(ampmRaw || '').toLowerCase().replace(/\./g, '');
  if (!Number.isFinite(h)) return '';
  if (ampm === 'pm' && h < 12) h += 12;
  if (ampm === 'am' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function extractTimeRangesDe(text) {
  const s = String(text || '');
  const re = /(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\s*(?:to|–|—|-)\s*(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)/gi;
  const ranges = [];
  let m;
  while ((m = re.exec(s)) !== null) {
    const start = to24hTimeStr(m[1], m[2], m[3]);
    const end = to24hTimeStr(m[4], m[5], m[6]);
    if (start && end) {
      const label = `${start}–${end}`;
      if (!ranges.includes(label)) ranges.push(label);
    }
  }
  return ranges;
}

function extractSingleDayLabelDe(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  // Ignore summary sentences referring to multiple days at once
  if (/\b(?:both\s+(?:event\s+)?days|either\s+\w+\s+or|each\s+event\s+day)\b/i.test(s)) return null;
  const dayMatches = s.match(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/gi) || [];
  const uniqueDays = [...new Set(dayMatches.map(d => d.toLowerCase()))];
  if (uniqueDays.length !== 1) return null;

  const wdDe = EN_WEEKDAY_DE[uniqueDays[0]];
  const dateM = s.match(/\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+([A-Za-z]+)\s+(\d{1,2})\b/i);
  if (dateM) {
    const mon = EN_MONTH_NUM[dateM[1].toLowerCase()];
    const dayNum = Number(dateM[2]);
    if (mon && Number.isFinite(dayNum) && dayNum >= 1 && dayNum <= 31) {
      return `${wdDe}, ${String(dayNum).padStart(2, '0')}.${String(mon).padStart(2, '0')}.`;
    }
  }
  return wdDe;
}

const GENERIC_SPAWN_HEADING_RE = /^(?:spawns?|wild\s+encounters?|wild\s+spawns?|rotating\s+habitats?(?:\s+hours?)?|explore\s+four\s+habitats?|featured\s+pok[eé]mon|event\s+spawns?)$/i;
const RARE_CONTINUATION_RE = /(?:if\s+you['’]re\s+lucky|you\s+might\s+(?:even|also)\s+encounter|rarer?\s+encounters?|lucky\s+trainers)/i;

function normalizeSpawnGroupLabel(rawLabel) {
  const s = String(rawLabel || '').trim();
  if (!s) return '';
  if (/^ticket\s*holder\s+incense/i.test(s)) return 'Rauch (Ticket)';
  if (/^incense\s+encounters?$/i.test(s)) return 'Rauch-Begegnungen';
  if (/^across\s+the\s+habitats?$/i.test(s)) return 'Alle Habitate';
  if (/^mighty\s+pok[eé]mon$/i.test(s)) return 'Mächtige Pokémon';
  const dayOnly = extractSingleDayLabelDe(s);
  if (dayOnly && s.length <= 42) return dayOnly;
  return s;
}

function inferSpawnGroupKind(label, schedule, rawHint = '') {
  const comb = `${label || ''} ${rawHint || ''}`;
  if (/ticket|deluxe/i.test(comb)) return 'ticket';
  if (/rauch|incense|lure|lockmodul/i.test(comb)) return 'incense';
  if (/^(?:Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonntag)\b/i.test(label || '')) return 'day';
  if (schedule && /\d{2}:\d{2}–\d{2}:\d{2}/.test(schedule)) return 'habitat';
  return 'group';
}

function parseSpawnGroupsFromSection(secTitle, bodyHtml) {
  const groups = [];
  const tokenRe = /<(h[234])\b[^>]*>([\s\S]*?)<\/\1>|<ul\b[^>]*class="[^"]*\bpkmn-list[^"]*"[^>]*>([\s\S]*?)<\/ul>|<div\b[^>]*class="[^"]*\bpkmn-list[^"]*"[^>]*>([\s\S]*?)<\/div>|<(p|li)\b[^>]*>([\s\S]*?)<\/\5>/gi;

  const cleanSecTitle = String(secTitle || '').trim();
  const defaultSectionLabel = (cleanSecTitle && !GENERIC_SPAWN_HEADING_RE.test(cleanSecTitle))
    ? normalizeSpawnGroupLabel(cleanSecTitle)
    : '';

  let pendingLabel = '';
  let pendingTimes = [];
  let pendingRare = false;
  let pendingKindHint = '';
  let sectionPrefix = '';

  const flushGroup = (list) => {
    if (!list.length) return;
    const isRareContinuation = pendingRare && !pendingLabel && pendingTimes.length === 0 && groups.length > 0;
    if (isRareContinuation) {
      const prev = groups[groups.length - 1];
      prev.pokemon = dedupeByName([...prev.pokemon, ...list.map(it => ({ ...it, rare: true }))]);
      pendingRare = false;
      return;
    }

    const baseLabel = pendingLabel || sectionPrefix || defaultSectionLabel || 'Wild-Spawns';
    const fullLabel = sectionPrefix && pendingLabel && pendingLabel !== sectionPrefix && /^(?:Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonntag)\b/i.test(pendingLabel)
      ? `${sectionPrefix} · ${pendingLabel}`
      : baseLabel;
    const schedule = pendingTimes.length > 0 ? `${pendingTimes.join(' & ')} Uhr` : '';
    const kind = inferSpawnGroupKind(fullLabel, schedule, pendingKindHint || cleanSecTitle);
    const taggedList = pendingRare ? list.map(it => ({ ...it, rare: true })) : list;

    const existing = groups.find(g => g.label === fullLabel && (g.schedule || '') === schedule);
    if (existing) {
      existing.pokemon = dedupeByName([...existing.pokemon, ...taggedList]);
    } else {
      const entry = { label: fullLabel, pokemon: dedupeByName(taggedList) };
      if (schedule) entry.schedule = schedule;
      if (kind && kind !== 'group') entry.kind = kind;
      groups.push(entry);
    }
    pendingLabel = '';
    pendingTimes = [];
    pendingRare = false;
    pendingKindHint = '';
  };

  let tm;
  while ((tm = tokenRe.exec(bodyHtml)) !== null) {
    if (tm[1]) {
      // Heading h2/h3/h4
      const hText = stripTags(tm[2]);
      if (!hText) continue;
      if (GENERIC_SPAWN_HEADING_RE.test(hText)) {
        sectionPrefix = '';
        pendingLabel = '';
        pendingTimes = [];
        pendingRare = false;
        pendingKindHint = '';
        continue;
      }
      const norm = normalizeSpawnGroupLabel(hText);
      const isContainerSection = /^Mächtige Pokémon$/i.test(norm);
      if (isContainerSection) {
        sectionPrefix = norm;
        pendingLabel = '';
      } else {
        if (!/^(?:Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonntag)\b/i.test(norm)) {
          sectionPrefix = '';
        }
        pendingLabel = norm;
      }
      pendingTimes = extractTimeRangesDe(hText);
      pendingRare = RARE_CONTINUATION_RE.test(hText);
      pendingKindHint = hText;
    } else if (tm[3] !== undefined || tm[4] !== undefined) {
      // Pokémon list block
      const listHtml = tm[3] !== undefined ? tm[3] : tm[4];
      const items = parsePokemonItems(listHtml, false);
      flushGroup(items);
    } else if (tm[5]) {
      // <p> or non-pkmn <li>
      const pHtml = tm[6] || '';
      if (/pkmn-list-item|pkmn-name/i.test(pHtml)) continue;
      const pText = stripTags(pHtml);
      if (!pText) continue;

      const times = extractTimeRangesDe(pText);
      const dayLabel = extractSingleDayLabelDe(pText);
      const isTicketIncense = /\bticket\s+holders?\b/i.test(pText) && /\bincense\b/i.test(pText);
      const isRareText = RARE_CONTINUATION_RE.test(pText);

      if (isTicketIncense) {
        pendingLabel = 'Rauch (Ticket)';
        pendingKindHint = pText;
        pendingTimes = times;
        pendingRare = false;
      } else if (dayLabel) {
        pendingLabel = dayLabel;
        pendingTimes = times;
        pendingRare = false;
        pendingKindHint = pText;
      } else if (times.length > 0) {
        // Standalone schedule lines like "10:00 a.m. to 11:00 a.m." (ignore broad intro sentences)
        const isBroadIntro = /\b(?:rotate\s+hourly|both\s+event\s+days|outside\s+of\s+these\s+times|each\s+event\s+day)\b/i.test(pText);
        if (!isBroadIntro) {
          for (const tr of times) {
            if (!pendingTimes.includes(tr)) pendingTimes.push(tr);
          }
        }
      } else if (isRareText && !pendingLabel) {
        pendingRare = true;
      }
    }
  }

  return groups;
}

function normalizeMoveLookupKey(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const MOVES_EN_DE_META = new Map([
  ['energyball', { de: 'Energieball', type: 'Pflanze', kind: 'charged' }],
  ['chillingwater', { de: 'Kalte Dusche', type: 'Wasser', kind: 'charged' }],
  ['hydrocannon', { de: 'Aquahaubitze', type: 'Wasser', kind: 'charged' }],
  ['earthpower', { de: 'Erdkräfte', type: 'Boden', kind: 'charged' }],
  ['suckerpunch', { de: 'Tiefschlag', type: 'Unlicht', kind: 'fast' }],
  ['brutalswing', { de: 'Wirbler', type: 'Unlicht', kind: 'charged' }],
  ['frenzyplant', { de: 'Flora-Statue', type: 'Pflanze', kind: 'charged' }],
  ['blastburn', { de: 'Lohekanonade', type: 'Feuer', kind: 'charged' }],
  ['icywind', { de: 'Eissturm', type: 'Eis', kind: 'charged' }],
  ['mudslap', { de: 'Lehmschelle', type: 'Boden', kind: 'fast' }],
  ['gigatonhammer', { de: 'Riesenhammer', type: 'Stahl', kind: 'charged' }],
  ['kowtowcleave', { de: 'Kniefallspalter', type: 'Unlicht', kind: 'charged' }],
  ['glaiverush', { de: 'Großklingenstoß', type: 'Drache', kind: 'charged' }],
  ['psystrike', { de: 'Psychostoß', type: 'Psycho', kind: 'charged' }]
]);

function resolveMoveMetaDe(moveNameEn, fallbackKind = 'charged') {
  const cleanEn = String(moveNameEn || '').replace(/\s+/g, ' ').trim();
  const key = normalizeMoveLookupKey(cleanEn);
  const hit = key ? MOVES_EN_DE_META.get(key) : null;
  if (hit) {
    return {
      move: hit.de || cleanEn,
      moveType: hit.type || '',
      moveKind: hit.kind || fallbackKind
    };
  }
  return {
    move: cleanEn,
    moveType: '',
    moveKind: fallbackKind
  };
}

function parseMovesFromSection(bodyHtml) {
  const out = [];
  const seen = new Set();

  const subRe = /<h[234][^>]*>([\s\S]*?)<\/h[234]>/gi;
  const subs = [];
  let sm;
  while ((sm = subRe.exec(bodyHtml)) !== null) {
    subs.push({ title: stripTags(sm[1]), start: sm.index + sm[0].length, tagStart: sm.index });
  }
  const chunks = subs.length > 0
    ? [
        { title: '', html: bodyHtml.slice(0, subs[0].tagStart) },
        ...subs.map((s, idx) => ({
          title: s.title,
          html: bodyHtml.slice(s.start, idx + 1 < subs.length ? subs[idx + 1].tagStart : bodyHtml.length)
        }))
      ]
    : [{ title: '', html: bodyHtml }];

  const moveMentionRe = /\b(Fast|Charged)\s+Attack\s+([A-Za-z0-9'’\-]+(?:\s+[A-Za-z0-9'’\-]+){0,4}?)(?=\s*(?:[.,!;:\(\n]|\b(?:when|during|from|until|starting|if|by|after|that|which|in\s+trainer|in\s+gyms)\b|$))/i;

  for (const ch of chunks) {
    const pkmnItems = parsePokemonItems(ch.html, false);
    const paraRe = /<(p|li)(?![^>]*pkmn-list-item)[^>]*>([\s\S]*?)<\/\1>/gi;
    let pm;
    while ((pm = paraRe.exec(ch.html)) !== null) {
      const pText = stripTags(pm[2]);
      if (!pText || !/\b(?:Fast|Charged)\s+Attack\b/i.test(pText)) continue;
      const mvM = pText.match(moveMentionRe);
      if (!mvM) continue;

      const rawKind = mvM[1].toLowerCase() === 'fast' ? 'fast' : 'charged';
      const moveEn = mvM[2].replace(/[.,!;:]+$/, '').trim();
      if (!moveEn) continue;

      let pokeEn = '';
      const evolveTargetM = pText.match(/\bto\s+(?:get|obtain|receive)\s+(?:an?\s+)?(.+?)\s+that\s+knows\s+the\s+(?:Fast|Charged)\s+Attack\b/i);
      const caughtTargetM = pText.match(/^(.+?)\s+(?:caught|encountered|hatched|obtained|rescued|defeated)\b[^.]*?\b(?:will\s+)?know(?:s)?\s+the\s+(?:Fast|Charged)\s+Attack\b/i);
      const directTargetM = pText.match(/^(.+?)\s+(?:will|can)\s+(?:also\s+)?(?:know|learn)\s+the\s+(?:Fast|Charged)\s+Attack\b/i);

      if (evolveTargetM) {
        pokeEn = evolveTargetM[1].trim();
      } else if (caughtTargetM) {
        pokeEn = caughtTargetM[1].trim();
      } else if (directTargetM) {
        pokeEn = directTargetM[1].trim();
      } else if (
        ch.title &&
        normalizeMoveLookupKey(ch.title) !== normalizeMoveLookupKey(moveEn) &&
        !/^(?:moves?|featured\s+attacks?|exclusive\s+attacks?)$/i.test(ch.title)
      ) {
        pokeEn = ch.title.trim();
      } else if (pkmnItems.length > 0) {
        pokeEn = pkmnItems[pkmnItems.length - 1].name;
      }

      pokeEn = pokeEn.replace(/^(?:a|an|the)\s+/i, '').replace(/[.,!;:]+$/, '').trim();
      if (!pokeEn || pokeEn.length > 60) continue;

      const matchedPk =
        pkmnItems.find(it => it.name.toLowerCase() === pokeEn.toLowerCase()) ||
        (pkmnItems.length > 0 ? pkmnItems[pkmnItems.length - 1] : null);
      const dex = matchedPk?.dex || null;

      let method = 'event';
      if (/\bevolv(?:e|ed|ing)\b/i.test(pText)) method = 'evolve';
      else if (/\braids?\b/i.test(pText)) method = 'raid';
      else if (/\bhatch(?:ed|ing)?\b|\beggs?\b/i.test(pText)) method = 'egg';
      else if (/\bresearch\b/i.test(pText)) method = 'research';

      const resolved = resolveMoveMetaDe(moveEn, rawKind);
      const key = `${pokeEn.toLowerCase()}|${resolved.move.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const entry = {
        pokemon: pokeEn,
        move: resolved.move,
        moveKind: resolved.moveKind,
        method
      };
      if (dex) entry.dex = dex;
      if (resolved.moveType) entry.moveType = resolved.moveType;
      out.push(entry);
    }
  }

  return out;
}

function extractBalancedHtmlByClass(html, classToken) {
  const out = [];
  if (!html || typeof html !== 'string') return out;
  const openRe = new RegExp(`<([a-z0-9]+)\\b[^>]*class="[^"]*\\b${classToken}\\b[^"]*"[^>]*>`, 'gi');
  let m;
  while ((m = openRe.exec(html)) !== null) {
    const tag = m[1].toLowerCase();
    const startIdx = m.index;
    const contentStart = openRe.lastIndex;
    const tagRe = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, 'gi');
    tagRe.lastIndex = contentStart;
    let depth = 1;
    let tm;
    let endIdx = -1;
    let contentEnd = -1;
    while ((tm = tagRe.exec(html)) !== null) {
      if (tm[1] === '/') {
        depth--;
        if (depth === 0) {
          contentEnd = tm.index;
          endIdx = tagRe.lastIndex;
          break;
        }
      } else if (!/\/>$/.test(tm[0])) {
        depth++;
      }
    }
    if (contentEnd >= contentStart) {
      out.push({ start: startIdx, end: endIdx, innerHtml: html.slice(contentStart, contentEnd) });
      openRe.lastIndex = endIdx;
    }
  }
  return out;
}

function resolveResearchRewardFromBlock(blockHtml, rawLabel) {
  const txt = String(rawLabel || '').replace(/\s+/g, ' ').trim();
  if (!txt) return '';
  const bareQtyM = txt.match(/^[×x]\s*(\d[\d.,]*)$/i);
  if (!bareQtyM) return txt;
  const qty = bareQtyM[1];
  const imgM = String(blockHtml || '').match(/<img\b[^>]*>/i);
  const imgTag = imgM ? imgM[0] : '';
  const srcM = imgTag.match(/\bsrc="([^"]+)"/i);
  const altM = imgTag.match(/\balt="([^"]+)"/i);
  const hint = `${altM ? altM[1] : ''} ${srcM ? srcM[1] : ''}`.toLowerCase();

  const ITEM_IMG_RULES = [
    [/stardust/i, 'Stardust'],
    [/\bxp\b|experience/i, 'XP'],
    [/silver[-_\s]?pinap/i, 'Silver Pinap Berry'],
    [/golden[-_\s]?razz/i, 'Golden Razz Berry'],
    [/pinap/i, 'Pinap Berry'],
    [/razz/i, 'Razz Berry'],
    [/nanab/i, 'Nanab Berry'],
    [/ultra[-_\s]?ball/i, 'Ultra Ball'],
    [/great[-_\s]?ball/i, 'Great Ball'],
    [/poke[-_\s]?ball/i, 'Poké Ball'],
    [/rare[-_\s]?candy[-_\s]?xl/i, 'Rare Candy XL'],
    [/rare[-_\s]?candy/i, 'Rare Candy'],
    [/mega[-_\s]?energy|mega_energy/i, 'Mega Energy'],
    [/candy[-_\s]?xl/i, 'Candy XL'],
    [/\bcandy\b/i, 'Candy'],
    [/star[-_\s]?piece/i, 'Star Piece'],
    [/lucky[-_\s]?egg/i, 'Lucky Egg'],
    [/incense/i, 'Incense'],
    [/super[-_\s]?incubator/i, 'Super Incubator'],
    [/incubator/i, 'Incubator'],
    [/raid[-_\s]?pass|battle[-_\s]?pass|paid[-_\s]?raid/i, 'Premium Battle Pass'],
    [/lure/i, 'Lure Module'],
    [/max[-_\s]?revive/i, 'Max Revive'],
    [/revive/i, 'Revive'],
    [/max[-_\s]?potion/i, 'Max Potion'],
    [/hyper[-_\s]?potion/i, 'Hyper Potion'],
    [/super[-_\s]?potion/i, 'Super Potion'],
    [/potion/i, 'Potion'],
    [/poffin/i, 'Poffin']
  ];
  for (const [re, name] of ITEM_IMG_RULES) {
    if (re.test(hint)) {
      return `${qty} ${name}`;
    }
  }
  return txt;
}

function parseSpecialResearchSteps(html) {
  const lines = [];
  if (!html || typeof html !== 'string') return lines;
  const steps = extractBalancedHtmlByClass(html, 'step-item');
  if (steps.length === 0) return lines;
  const multiStep = steps.length > 1;

  for (let sIdx = 0; sIdx < steps.length; sIdx++) {
    const stepHtml = steps[sIdx].innerHtml;
    const numBlocks = extractBalancedHtmlByClass(stepHtml, 'step-number');
    const stepNum = (numBlocks[0] ? stripTags(numBlocks[0].innerHtml) : String(sIdx + 1)).replace(/[^\d]/g, '') || String(sIdx + 1);
    const stepPrefix = multiStep ? `(Schritt ${stepNum}/${steps.length}) ` : '';

    // Aufgaben + Einzelbelohnungen (.task-reward, nicht .task-reward-wrapper)
    const taskBlocks = extractBalancedHtmlByClass(stepHtml, 'task-reward(?!-wrapper)');
    for (const tb of taskBlocks) {
      const taskTextBlocks = extractBalancedHtmlByClass(tb.innerHtml, 'task-text');
      const rewardLabelBlocks = extractBalancedHtmlByClass(tb.innerHtml, 'reward-label');
      const taskTxt = taskTextBlocks[0] ? stripTags(taskTextBlocks[0].innerHtml) : '';
      const rawRewardTxt = rewardLabelBlocks[0] ? stripTags(rewardLabelBlocks[0].innerHtml) : '';
      const rewardTxt = resolveResearchRewardFromBlock(tb.innerHtml, rawRewardTxt);
      if (!taskTxt) continue;
      if (rewardTxt) {
        lines.push(`${stepPrefix}${taskTxt} REWARDS ${rewardTxt}`);
      } else {
        lines.push(`${stepPrefix}${taskTxt}`);
      }
    }

    // Schritt-Abschlussbelohnungen (.page-reward)
    const pageRewards = extractBalancedHtmlByClass(stepHtml, 'page-reward(?!-wrapper|-list|-item)');
    const rawCompRewards = [];
    for (const pr of pageRewards) {
      const lbls = extractBalancedHtmlByClass(pr.innerHtml, 'reward-label');
      const rawTxt = lbls[0] ? stripTags(lbls[0].innerHtml) : stripTags(pr.innerHtml);
      const resolved = resolveResearchRewardFromBlock(pr.innerHtml, rawTxt);
      if (resolved) rawCompRewards.push(resolved);
    }
    const dedupedComp = dedupeStrings(rawCompRewards);
    const namedComp = dedupedComp.filter(r => !/^[×x]\s*\d[\d.,]*$/i.test(r));
    const compRewards = namedComp.length > 0 ? namedComp : dedupedComp;
    if (compRewards.length > 0) {
      const label = multiStep ? `Abschluss Schritt ${stepNum}/${steps.length}` : 'Abschluss-Belohnung';
      lines.push(`${label} REWARDS ${compRewards.join(' · ')}`);
    }
  }
  return lines;
}

function parseLeekDuckHtml(html) {
  const result = {
    pageTitle: '',
    freeBonuses: [],
    deluxeBonuses: [],
    spawns: [],
    spawnGroups: [],
    featuredMoves: [],
    raids: [],
    eggs: [],
    research: []
  };
  if (!html || typeof html !== 'string') return result;

  // Aktuellen Event-Titel direkt von der LeekDuck-Detailseite lesen (oft aktueller als ScrapedDuck)
  const h1M = html.match(/<h1[^>]*class="[^"]*page-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i)
    || html.match(/<meta[^>]*property="og:title"[^>]*content="([^"]+)"/i);
  if (h1M && h1M[1]) {
    result.pageTitle = stripTags(h1M[1])
      .replace(/\s*[–—|-]\s*Leek\s*Duck\b.*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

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

    // Split sub-blocks by h2/h3/h4 headings inside this section (e.g. <h2>Event Ticket</h2>)
    const subRe = /<h[234][^>]*>([\s\S]*?)<\/h[234]>/gi;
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
      const parsedGroups = parseSpawnGroupsFromSection(sec.title, body);
      if (parsedGroups.length > 0) {
        for (const g of parsedGroups) {
          result.spawns.push(...g.pokemon);
        }
        result.spawnGroups.push(...parsedGroups);
      } else {
        for (const ch of chunks) {
          const isRare = RARE_RE.test(ch.title) || RARE_RE.test(ch.html.slice(0, 260));
          result.spawns.push(...parsePokemonItems(ch.html, isRare));
        }
      }
    } else if (/raid|max-?battle|dynamax|gigantamax/.test(secKey)) {
      const raidSecText = stripTags(body);
      const raidSecHasSpecialBg = /\bspecial\s+background/i.test(raidSecText) ||
        /(?:from|in)\s+(?:five-star\s+|mega\s+|primal\s+|max\s+)?raids?[^.]{0,140}special\s+background|special\s+background[^.]{0,140}(?:from|in)\s+(?:five-star\s+|mega\s+|primal\s+|max\s+)?raids?/i.test(stripTags(html));
      const megaExplicitlyBg = /\bmega\s+raids?[^.]{0,120}special\s+background|special\s+background[^.]{0,120}mega\s+raids?/i.test(stripTags(html));
      const shadowExplicitlyBg = /\bshadow\s+raids?[^.]{0,120}special\s+background|special\s+background[^.]{0,120}shadow\s+raids?/i.test(stripTags(html));
      for (const ch of chunks) {
        const list = dedupeByName(parsePokemonItems(ch.html, false));
        if (list.length > 0) {
          const tier = normalizeTierLabel(ch.title || sec.title);
          const isMegaTier = /mega|proto|primal/i.test(tier);
          const isShadowTier = /crypto|shadow/i.test(tier);
          const chunkHasBg = /\bspecial\s+background/i.test(stripTags(ch.html)) ||
            (raidSecHasSpecialBg && (!isMegaTier || megaExplicitlyBg) && (!isShadowTier || shadowExplicitlyBg));
          const taggedList = chunkHasBg
            ? list.map(item => ({ ...item, hasSpecialBackground: true }))
            : list;
          const existing = result.raids.find(r => r.tier === tier);
          if (existing) existing.pokemon = dedupeByName([...existing.pokemon, ...taggedList]);
          else result.raids.push({ tier, pokemon: taggedList });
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
    } else if (/\bmoves?\b|\battacks?\b/.test(secKey)) {
      const parsedMoves = parseMovesFromSection(body);
      if (parsedMoves.length > 0) {
        result.featuredMoves.push(...parsedMoves);
      }
    } else if (/bonus|ticket|pass|deluxe|add-?on|feature/.test(secKey)) {
      if (/feature/.test(secKey) && /\b(?:Fast|Charged)\s+Attack\b/i.test(body)) {
        const parsedMoves = parseMovesFromSection(body);
        if (parsedMoves.length > 0) {
          result.featuredMoves.push(...parsedMoves);
        }
      }
      const DELUXE_LEAD_RE = /\b(optional\s+us?\$|optional\s+paid|us?\$[\d.,]+\s+ticket|paid\s+ticket|paid\s+(?:timed|special)\s+research(?:\s+ticket)?|event\s+ticket|ticketed\s+bonus|go\s+pass\s+deluxe|upgrade\s+to\s+(?:the\s+)?go\s+pass\s+deluxe|purchase\s+a\s+ticket|for\s+us?\$[\d.,]+)\b/i;
      const FREE_LEAD_RE = /\b(complete\s+pass\s+tasks\s+to\s+rank\s+up|the\s+event\s+go\s+pass\s+features|reach\s+major\s+milestones\s+on\s+your\s+go\s+pass|free\s+(?:go\s+pass|version|track)|all\s+trainers\s+will\s+(?:receive|enjoy))\b/i;
      const TIER_TITLE_RE = /^tier\s+\d+|rank\s+\d+/i;
      let sectionDeluxeMode = DELUXE_RE.test(sec.title);
      let sectionPassMilestoneMode = /major\s+milestone/i.test(sec.title);
      for (const ch of chunks) {
        const isTierChunk = TIER_TITLE_RE.test(String(ch.title || '').trim());
        const rankM = String(ch.title || '').match(/\bRank\s+(\d+)\b/i);
        const chunkTitleIsDeluxe = DELUXE_RE.test(ch.title);
        // Reset carry-over modes when entering a brand new non-tier subsection
        if (!isTierChunk && ch.title && ch.title !== sec.title) {
          if (!chunkTitleIsDeluxe) sectionDeluxeMode = DELUXE_RE.test(sec.title);
          sectionPassMilestoneMode = /major\s+milestone/i.test(ch.title);
        }
        let curDeluxe = chunkTitleIsDeluxe || sectionDeluxeMode;
        let curPassMilestone = sectionPassMilestoneMode || Boolean(rankM);
        const hasBonusCards = /class="[^"]*bonus-text[^"]*"/i.test(ch.html);
        const tokenRe = hasBonusCards
          ? /<(p)\b[^>]*>([\s\S]*?)<\/p>|<div[^>]*class="[^"]*(bonus-text)[^"]*"[^>]*>([\s\S]*?)<\/div>/gi
          : /<(p)\b[^>]*>([\s\S]*?)<\/p>|<(li)(?![^>]*pkmn-list-item)[^>]*>([\s\S]*?)<\/li>/gi;
        let tm;
        while ((tm = tokenRe.exec(ch.html)) !== null) {
          if (tm[1]) {
            const pTxt = stripTags(tm[2]);
            if (!pTxt) continue;
            if (/major\s+milestones?\s+on\s+(?:your\s+)?(?:event\s+)?go\s+pass/i.test(pTxt)) {
              curPassMilestone = true;
              sectionPassMilestoneMode = true;
            }
            if (DELUXE_LEAD_RE.test(pTxt)) {
              curDeluxe = true;
              if (/strengthen\s+the\s+following\s+bonus|following\s+bonus/i.test(pTxt)) {
                sectionDeluxeMode = true;
              }
            } else if (FREE_LEAD_RE.test(pTxt)) {
              curDeluxe = false;
              sectionDeluxeMode = false;
            }
          } else {
            const txt = stripTags(tm[4]);
            if (!txt || txt.length > 220) continue;
            if (PASS_TASK_PTS_RE.test(txt)) {
              result.research.push(txt);
            } else {
              const effectivePrefix = rankM
                ? `(Ab Pass-Rang ${rankM[1]}) `
                : (curPassMilestone ? '(GO-Pass Meilenstein) ' : '');
              const tagged = effectivePrefix && !/^\((?:Ab\s+Pass-Rang|GO-Pass\s+Meilenstein)/i.test(txt) ? `${effectivePrefix}${txt}` : txt;
              if (curDeluxe || DELUXE_RE.test(txt)) {
                result.deluxeBonuses.push(tagged);
              } else {
                result.freeBonuses.push(tagged);
              }
            }
          }
        }
      }
    } else if (/research/.test(secKey)) {
      const RES_DELUXE_LEAD_RE = /\b(for\s+us?\$[\d.,]+|us?\$[\d.,]+|paid\s+timed\s+research|paid\s+special\s+research|purchasing\s+this\s+ticket|optional\s+paid|event\s+ticket|go\s+pass\s+deluxe)\b/i;
      const RES_FREE_LEAD_RE = /\b(at\s+no\s+cost|free\s+(?:timed|special|field)\s+research|event-themed\s+field\s+research)\b/i;
      for (const ch of chunks) {
        let curDeluxe = DELUXE_RE.test(ch.title) || DELUXE_RE.test(sec.title);
        const tokenRe = /<(p)\b[^>]*>([\s\S]*?)<\/p>|<(li)(?![^>]*pkmn-list-item)[^>]*>([\s\S]*?)<\/li>/gi;
        let tm;
        while ((tm = tokenRe.exec(ch.html)) !== null) {
          if (tm[1]) {
            const pTxt = stripTags(tm[2]);
            if (!pTxt) continue;
            if (RES_DELUXE_LEAD_RE.test(pTxt)) curDeluxe = true;
            else if (RES_FREE_LEAD_RE.test(pTxt)) curDeluxe = false;
          } else {
            const txt = stripTags(tm[4]);
            if (txt && txt.length >= 6 && txt.length <= 180) {
              if (curDeluxe && !PASS_TASK_PTS_RE.test(txt)) result.deluxeBonuses.push(txt);
              else result.research.push(txt);
            }
          }
        }
      }
    }
  }

  // Befristete & Spezialforschungen (.special-research-list / .step-item / .task-reward) unabhängig von h2-Überschriften parsen
  const stepResearchLines = parseSpecialResearchSteps(html);
  if (stepResearchLines.length > 0) {
    result.research.push(...stepResearchLines);
  }

  // Fallback: Bonus-Karten (.bonus-text) auch dann erfassen, wenn kein passendes h2-Header-Element darüber steht
  if (result.freeBonuses.length === 0 && result.deluxeBonuses.length === 0) {
    const bonusBlocks = extractBalancedHtmlByClass(html, 'bonus-text');
    for (const bb of bonusBlocks) {
      const txt = stripTags(bb.innerHtml);
      if (txt && txt.length >= 4 && txt.length <= 220) {
        if (DELUXE_RE.test(txt)) result.deluxeBonuses.push(txt);
        else result.freeBonuses.push(txt);
      }
    }
  }

  // Letzter Fallback für reine Info-/Forschungs-Events ohne strukturierte Sektionen: Beschreibung aus .event-description
  if (
    result.freeBonuses.length === 0 &&
    result.deluxeBonuses.length === 0 &&
    result.spawns.length === 0 &&
    result.raids.length === 0 &&
    result.eggs.length === 0 &&
    result.research.length === 0
  ) {
    const descBlocks = extractBalancedHtmlByClass(html, 'event-description');
    for (const db of descBlocks) {
      const pRe = /<(?:p|li)\b[^>]*>([\s\S]*?)<\/(?:p|li)>/gi;
      let pm;
      while ((pm = pRe.exec(db.innerHtml)) !== null) {
        const txt = stripTags(pm[1]);
        if (txt && txt.length >= 12 && txt.length <= 220) {
          result.freeBonuses.push(txt);
        }
      }
    }
  }

  const isIsolatedAttackPower = (s) => /^(?:Trainer\s*Battles?|Raid\s*Battles?|Gyms?\s*(?:and|&)\s*Raids?|Trainerk[aä]mpfe?|Raid-?K[aä]mpfe?|Arenen?\s*(?:und|&)\s*Raids?)\s*:\s*\d+\s*(?:power|St[aä]rke|Leistung|Schaden)\b/i.test(String(s || '').trim());
  const isNonBonusNoiseLine = (s) => {
    const t = String(s || '').trim();
    if (!t) return true;
    // Preis-/Kaufzeilen wie "US$4.99: Upgrade to GO Pass Deluxe..."
    if (/^(?:US?\$|\$|€)\s*\d+[.,]?\d*\s*[:–—-]/i.test(t) || /^\d+[.,]?\d*\s*(?:US-?Dollar|USD|EUR|€)\s*[:–—-]/i.test(t)) return true;
    // Reine Termin-/Kalenderzeilen (z. B. Community-Day-Termine in Saison-Übersichten oder Meteor-Schauer-Daten)
    if (/^(?:[A-ZÄÖÜa-zäöüß-]+:\s*)?(?:\d{1,2}\.?\s*[–—-]\s*\d{1,2}\.?\s+(?:Jan|Feb|Mar|Mär|Apr|May|Mai|Jun|Jul|Aug|Sep|Oct|Okt|Nov|Dec|Dez)|(?:Jan|Feb|Mar|Mär|Apr|May|Mai|Jun|Jul|Aug|Sep|Oct|Okt|Nov|Dec|Dez)[a-zäöü]*\s+\d{1,2}(?:\s*[–—-]\s*\d{1,2})?,?\s+20\d{2})/i.test(t)) return true;
    if (/^\d{1,2}\.?\s+(?:Jan|Feb|Mar|Mär|Apr|May|Mai|Jun|Jul|Aug|Sep|Oct|Okt|Nov|Dec|Dez)[a-zäöü]*\s+20\d{2}\s*[–—-]/i.test(t)) return true;
    if (/^Pokémon\s+GO\s+Tour\b.*20\d{2}\s*$/i.test(t)) return true;
    return false;
  };
  result.freeBonuses = dedupeStrings(result.freeBonuses).filter(s => !isIsolatedAttackPower(s) && !isNonBonusNoiseLine(s)).slice(0, 18);
  result.deluxeBonuses = dedupeStrings(result.deluxeBonuses).filter(s => !isIsolatedAttackPower(s) && !isNonBonusNoiseLine(s)).slice(0, 18);
  result.spawns = dedupeByName(result.spawns).slice(0, 64);
  result.spawnGroups = Array.isArray(result.spawnGroups) && result.spawnGroups.length >= 2 ? result.spawnGroups : [];
  result.featuredMoves = Array.isArray(result.featuredMoves) ? result.featuredMoves.slice(0, 32) : [];
  result.research = dedupeStrings(result.research).slice(0, 40);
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

  parsed.freeBonuses = dedupeStrings(parsed.freeBonuses).slice(0, 18);
  parsed.deluxeBonuses = dedupeStrings(parsed.deluxeBonuses).slice(0, 18);
  parsed.spawns = dedupeByName(parsed.spawns).slice(0, 64);
  parsed.spawnGroups = Array.isArray(parsed.spawnGroups) && parsed.spawnGroups.length >= 2 ? parsed.spawnGroups : [];
  parsed.featuredMoves = Array.isArray(parsed.featuredMoves) ? parsed.featuredMoves.slice(0, 32) : [];
  parsed.research = dedupeStrings(parsed.research).slice(0, 40);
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

const POGO_GLOSSARY_EN_DE = [
  [/\bCommunity Day Classic\b/gi, 'Community Day Classic'],
  [/\bCommunity Day\b/gi, 'Community Day'],
  [/\bBuddy Hearts?\b/gi, 'Kumpel-Herzen'],
  [/\bBuddy\b/gi, 'Kumpel'],
  [/\bPower Spots?\b/gi, 'Kraftquellen'],
  [/\bMax Particle Packs?\b/gi, 'Dyna-Partikel-Pack'],
  [/\bMax Particles?\b/gi, 'Dyna-Partikel'],
  [/\bGigantamax Battles?\b/gi, 'Gigadynamax-Kämpfe'],
  [/\bDynamax Battles?\b/gi, 'Dynamax-Kämpfe'],
  [/\bMax Battles?\b/gi, 'Dyna-Kämpfe'],
  [/\bMax Mushrooms?\b/gi, 'Dyna-Pilz'],
  [/\bField Research tasks?\b/gi, 'Feldforschungsaufgaben'],
  [/\bField Research\b/gi, 'Feldforschung'],
  [/\bSpecial Research\b/gi, 'Spezialforschung'],
  [/\bTimed Research\b/gi, 'Befristete Forschung'],
  [/\bCollection Challenges?\b/gi, 'Sammler-Herausforderungen'],
  [/\bPokéStop Showcases?\b/gi, 'PokéStop-Showcases'],
  [/\bSpecial Trades?\b/gi, 'Spezial-Tausche'],
  [/\bRemote Raid Passes\b/gi, 'Fern-Raid-Pässe'],
  [/\bRemote Raid Pass\b/gi, 'Fern-Raid-Pass'],
  [/\bRemote Raids?\b/gi, 'Fern-Raids'],
  [/\bPremium Battle Passes\b/gi, 'Premium-Kampf-Pässe'],
  [/\bPremium Battle Pass\b/gi, 'Premium-Kampf-Pass'],
  [/\bRaid Passes\b/gi, 'Raid-Pässe'],
  [/\bRaid Pass\b/gi, 'Raid-Pass'],
  [/\bRaid Battles?\b/gi, 'Raid-Kämpfe'],
  [/\bTrainer Battles?\b/gi, 'Trainerkämpfe'],
  [/\bAdventure Effects?\b/gi, 'Abenteuereffekt'],
  [/\bEgg Hatch Distance\b/gi, 'Schlüpf-Distanz'],
  [/\bHatch Distance\b/gi, 'Schlüpf-Distanz'],
  [/\bCatch Stardust\b/gi, 'Fang-Sternenstaub'],
  [/\bHatch Stardust\b/gi, 'Schlüpf-Sternenstaub'],
  [/\bTrade Stardust\b/gi, 'Tausch-Sternenstaub'],
  [/\bStardust\b/gi, 'Sternenstaub'],
  [/\bCatch XP\b/gi, 'Fang-EP'],
  [/\bHatch XP\b/gi, 'Schlüpf-EP'],
  [/\bRaid XP\b/gi, 'Raid-EP'],
  [/\bXP\b/g, 'EP'],
  [/\bRare Candy XL\b/gi, 'Sonderbonbon-XL'],
  [/\bRare Cand(?:y|ies)\b/gi, 'Sonderbonbon'],
  [/\bCatch Candy\b/gi, 'Fang-Bonbons'],
  [/\bTransfer Candy\b/gi, 'Verschick-Bonbons'],
  [/\bHatch Candy\b/gi, 'Schlüpf-Bonbons'],
  [/\bCandy XL\b/gi, 'XL-Bonbons'],
  [/\bCand(?:y|ies)\b/gi, 'Bonbons'],
  [/\bMega Energy\b/gi, 'Mega-Energie'],
  [/\bLucky Eggs?\b/gi, 'Glücks-Ei'],
  [/\bStar Pieces?\b/gi, 'Sternenstück'],
  [/\bDaily Adventure Incense\b/gi, 'Täglicher Abenteuerrauch'],
  [/\bIncense\b/gi, 'Rauch'],
  [/\bGlacial Lure Modules?\b/gi, 'Gletscher-Lockmodul'],
  [/\bMossy Lure Modules?\b/gi, 'Moos-Lockmodul'],
  [/\bMagnetic Lure Modules?\b/gi, 'Magnet-Lockmodul'],
  [/\bRainy Lure Modules?\b/gi, 'Regen-Lockmodul'],
  [/\bGolden Lure Modules?\b/gi, 'Gold-Lockmodul'],
  [/\bLure Modules?\b/gi, 'Lockmodule'],
  [/\bTimed Incubators?\b/gi, 'Zeitgesteuerte Brutmaschine'],
  [/\bSuper Incubators\b/gi, 'Super-Brutmaschinen'],
  [/\bSuper Incubator\b/gi, 'Super-Brutmaschine'],
  [/\bEgg Incubators\b/gi, 'Ei-Brutmaschinen'],
  [/\bEgg Incubator\b/gi, 'Ei-Brutmaschine'],
  [/\bElite Charged TMs?\b/gi, 'Top-Lade-TM'],
  [/\bElite Fast TMs?\b/gi, 'Top-Sofort-TM'],
  [/\bCharged TMs?\b/gi, 'Lade-TM'],
  [/\bFast TMs?\b/gi, 'Sofort-TM'],
  [/\bSuper Rocket Radars?\b/gi, 'Super-Rocket-Radar'],
  [/\bRocket Radars?\b/gi, 'Rocket-Radar'],
  [/\bGolden Razz Berr(?:y|ies)\b/gi, 'Goldene Himmihbeere'],
  [/\bSilver Pinap Berr(?:y|ies)\b/gi, 'Silberne Sananabeere'],
  [/\bUltra Balls\b/gi, 'Hyperbälle'],
  [/\bUltra Ball\b/gi, 'Hyperball'],
  [/\bGreat Balls\b/gi, 'Superbälle'],
  [/\bGreat Ball\b/gi, 'Superball'],
  [/\bSpecial Backgrounds?\b/gi, 'Spezialhintergrund'],
  [/\bGrass[-‑ ]type\b/gi, 'Pflanze-Typ'],
  [/\bWater[-‑ ]type\b/gi, 'Wasser-Typ'],
  [/\bFire[-‑ ]type\b/gi, 'Feuer-Typ'],
  [/\bElectric[-‑ ]type\b/gi, 'Elektro-Typ'],
  [/\bIce[-‑ ]type\b/gi, 'Eis-Typ'],
  [/\bFighting[-‑ ]type\b/gi, 'Kampf-Typ'],
  [/\bPoison[-‑ ]type\b/gi, 'Gift-Typ'],
  [/\bGround[-‑ ]type\b/gi, 'Boden-Typ'],
  [/\bFlying[-‑ ]type\b/gi, 'Flug-Typ'],
  [/\bPsychic[-‑ ]type\b/gi, 'Psycho-Typ'],
  [/\bBug[-‑ ]type\b/gi, 'Käfer-Typ'],
  [/\bRock[-‑ ]type\b/gi, 'Gestein-Typ'],
  [/\bGhost[-‑ ]type\b/gi, 'Geist-Typ'],
  [/\bDragon[-‑ ]type\b/gi, 'Drache-Typ'],
  [/\bDark[-‑ ]type\b/gi, 'Unlicht-Typ'],
  [/\bSteel[-‑ ]type\b/gi, 'Stahl-Typ'],
  [/\bFairy[-‑ ]type\b/gi, 'Fee-Typ'],
  [/\bNormal[-‑ ]type\b/gi, 'Normal-Typ']
];

const POGO_PHRASE_RULES_DE = [
  [/^A Premium Battle Pass\.?$/i, 'Premium Kampf-Pass'],
  [/^And even more goodies!?$/i, 'Und noch mehr Extras!'],
  [/^Additional rewards\.?$/i, 'Zusätzliche Belohnungen'],
  [/^Additional encounters with event-themed Pok[eé]mon\.?$/i, 'Zusätzliche Begegnungen mit Event-Pokémon'],
  [/^Encounters with event-themed Pok[eé]mon\.?$/i, 'Begegnungen mit Event-Pokémon'],
  [/^Win a raid\s+(\d+)\s*PTS$/i, 'Gewinne einen Raid – $1 Pkt.'],
  [/^Win a raid\.?$/i, 'Gewinne einen Raid'],
  [/^Hatch an Egg\s+(\d+)\s*PTS$/i, 'Brüte ein Ei aus – $1 Pkt.'],
  [/^Hatch an Egg\.?$/i, 'Brüte ein Ei aus'],
  [/^Catch a Pok[eé]mon\s+(\d+)\s*PTS$/i, 'Fange ein Pokémon – $1 Pkt.'],
  [/^Double Incense duration during event hours\.?$/i, 'Doppelte Rauch-Wirkungsdauer während der Event-Stunden'],
  [/^Double duration during event hours\.?$/i, 'Doppelte Wirkungsdauer während der Event-Stunden'],
  [/^Increased chance of encountering Shiny Pok[eé]mon during event hours\.?$/i, 'Erhöhte Chance, Schillernden Pokémon während der Event-Stunden zu begegnen'],
  [/^Power Spots will refresh more frequently\.?\*?$/i, 'Kraftquellen werden häufiger aktualisiert'],
  [/^Additional Power Spots will be active\.?\*?$/i, 'Zusätzliche Kraftquellen werden aktiv sein'],
  [/^(\d+[×x])\s+chance for Trainers level 31 and up to receive Candy XL from catching Pok[eé]mon\.?\*?$/i, '$1 Chance für Trainer ab Level 31, XL-Bonbons beim Fangen von Pokémon zu erhalten'],
  [/^Increased chance for Trainers level 31 and up to receive Candy XL from catching Pok[eé]mon\.?\*?$/i, 'Erhöhte Chance für Trainer ab Level 31, XL-Bonbons beim Fangen von Pokémon zu erhalten'],
  [/^Up to (\d+|two|three|four|five|six|seven|eight|nine|ten) Special Trades? (?:can be made per day|for the day|per day)\.?[\*†]*$/i, (_, n) => {
    const map = { two: 'zwei', three: 'drei', four: 'vier', five: 'fünf', six: 'sechs', seven: 'sieben', eight: 'acht', nine: 'neun', ten: 'zehn' };
    return `Bis zu ${map[n.toLowerCase()] || n} Spezialtausche pro Tag`;
  }],
  [/^Up to (\d+|two|three|four|five|six|seven|eight|nine|ten) (?:additional )?(?:free )?(?:daily )?Raid Pass(?:es)? from spinning (?:Photo Discs at Gyms|Gym Photo Discs)\.?$/i, 'Bis zu $1 tägliche Raid-Pässe beim Drehen der Fotoscheiben von Arenen'],
  [/^GO Pass Deluxe:\s*One additional free Raid Pass per day from spinning (?:Photo Discs at Gyms|Gym Photo Discs)\.?$/i, 'GO Pass Deluxe: Ein zusätzlicher kostenloser Raid-Pass pro Tag beim Drehen der Fotoscheiben von Arenen'],
  [/^GO Pass Deluxe:\s*Receive up to two free Raid Passes per day from spinning (?:Photo Discs at Gyms|Gym Photo Discs)\.?$/i, 'GO Pass Deluxe: Bis zu zwei kostenlose Raid-Pässe pro Tag beim Drehen der Fotoscheiben von Arenen']
];

function applyPogoPhraseRulesDe(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  for (const [re, repl] of POGO_PHRASE_RULES_DE) {
    if (re.test(s)) return s.replace(re, repl);
  }
  return null;
}

let translateQueue = Promise.resolve();
const inFlightTranslations = new Map();

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchGoogleTranslateDe(text) {
  const run = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleepMs(350);
      else await sleepMs(90);
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=de&dt=t&q=${encodeURIComponent(text)}`;
      const raw = await fetchTextWithTimeout(url, 7000);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) continue;
        const joined = parsed[0].map(seg => (Array.isArray(seg) ? seg[0] : '')).join('').trim();
        if (joined) return joined;
      } catch {}
    }
    return null;
  };
  const next = translateQueue.then(run, run);
  translateQueue = next.catch(() => {});
  return next;
}

function matchInitialCase(source, target) {
  if (!source || !target) return target;
  return /^[A-ZÄÖÜ]/.test(source)
    ? target.charAt(0).toUpperCase() + target.slice(1)
    : target.toLowerCase();
}

const DU_IMPERATIVE_DATIVE_REFLEXIVE = new Map([
  ['holen', 'hole dir'],
  ['sichern', 'sichere dir'],
  ['schnappen', 'schnappe dir'],
  ['kaufen', 'kaufe dir'],
  ['gönnen', 'gönne dir'],
  ['verdienen', 'verdiene dir'],
  ['schauen', 'schau dir'],
  ['sehen', 'sieh dir'],
  ['merken', 'merke dir']
]);

const DU_IMPERATIVE_IRREGULAR = new Map([
  ['nehmen', 'nimm'],
  ['geben', 'gib'],
  ['sehen', 'sieh'],
  ['lesen', 'lies'],
  ['sprechen', 'sprich'],
  ['treffen', 'triff'],
  ['werfen', 'wirf'],
  ['helfen', 'hilf'],
  ['essen', 'iss'],
  ['vergessen', 'vergiss'],
  ['lassen', 'lass'],
  ['seien', 'sei'],
  ['tun', 'tu'],
  ['erhalten', 'erhalte'],
  ['halten', 'halte'],
  ['fangen', 'fange'],
  ['fahren', 'fahre'],
  ['tragen', 'trage'],
  ['schlagen', 'schlage'],
  ['laufen', 'laufe'],
  ['haben', 'hab'],
  ['werden', 'werde']
]);

function convertSieToDuGerman(text) {
  let s = String(text || '');
  if (!/\b(?:Sie|Ihnen|Ihr|Ihre|Ihrem|Ihren|Ihrer|Ihres)\b/.test(s)) return s;

  // 1) Aussagesätze / Modalverben mit "Sie <Verb>" bzw. "<Modalverb> Sie"
  const statementPairs = [
    [/\bSie\s+können\b/g, 'du kannst'],
    [/\b(können)\s+Sie\b/gi, (_, v) => `${matchInitialCase(v, 'kannst')} du`],
    [/\bSie\s+müssen\b/g, 'du musst'],
    [/\b(müssen)\s+Sie\b/gi, (_, v) => `${matchInitialCase(v, 'musst')} du`],
    [/\bSie\s+dürfen\b/g, 'du darfst'],
    [/\b(dürfen)\s+Sie\b/gi, (_, v) => `${matchInitialCase(v, 'darfst')} du`],
    [/\bSie\s+sollten\b/g, 'du solltest'],
    [/\b(sollten)\s+Sie\b/gi, (_, v) => `${matchInitialCase(v, 'solltest')} du`],
    [/\bSie\s+wollen\b/g, 'du willst'],
    [/\b(wollen)\s+Sie\b/gi, (_, v) => `${matchInitialCase(v, 'willst')} du`],
    [/\bSie\s+werden\b/g, 'du wirst'],
    [/\bSie\s+haben\b/g, 'du hast'],
    [/\bSie\s+sind\b/g, 'du bist'],
    [/\b(sind)\s+Sie\b/gi, (_, v) => `${matchInitialCase(v, 'bist')} du`],
    [/\bSie\s+erhalten\b/g, 'du erhältst'],
    [/\bSie\s+bekommen\b/g, 'du bekommst'],
    [/\bSie\s+finden\b/g, 'du findest'],
    [/\bSie\s+treffen\b/g, 'du triffst'],
    [/\bSie\s+fangen\b/g, 'du fängst'],
    [/\bSie\s+drehen\b/g, 'du drehst'],
    [/\bSie\s+öffnen\b/g, 'du öffnest'],
    [/\bSie\s+gewinnen\b/g, 'du gewinnst'],
    [/\bSie\s+spielen\b/g, 'du spielst']
  ];
  for (const [re, repl] of statementPairs) {
    s = s.replace(re, repl);
  }
  // Satzanfang "du ..." -> "Du ..."
  s = s.replace(/(^|[.!?]\s+)du\b/g, '$1Du');

  // 2) Reflexive Imperative ("holen Sie sich" -> "hole dir", "melden Sie sich" -> "melde dich")
  s = s.replace(/\b([A-ZÄÖÜa-zäöüß]{3,}(?:en|eln|ern))\s+Sie\s+sich\b/g, (full, verb) => {
    const low = verb.toLowerCase();
    if (DU_IMPERATIVE_DATIVE_REFLEXIVE.has(low)) {
      return matchInitialCase(verb, DU_IMPERATIVE_DATIVE_REFLEXIVE.get(low));
    }
    const base = DU_IMPERATIVE_IRREGULAR.get(low)
      || (low.endsWith('eln') ? `${low.slice(0, -3)}le`
        : low.endsWith('ern') ? `${low.slice(0, -3)}ere`
          : `${low.slice(0, -2)}e`);
    return `${matchInitialCase(verb, base)} dich`;
  });

  // 3) Imperative ("Verb + Sie", z.B. "Wählen Sie", "Nehmen Sie", "Absolvieren Sie", "Öffnen Sie")
  s = s.replace(/\b([A-ZÄÖÜa-zäöüß]{3,}(?:en|eln|ern))\s+Sie\b/g, (full, verb) => {
    const low = verb.toLowerCase();
    if (DU_IMPERATIVE_IRREGULAR.has(low)) {
      return matchInitialCase(verb, DU_IMPERATIVE_IRREGULAR.get(low));
    }
    if (low.endsWith('eln')) return matchInitialCase(verb, `${low.slice(0, -3)}le`);
    if (low.endsWith('ern')) return matchInitialCase(verb, `${low.slice(0, -3)}ere`);
    return matchInitialCase(verb, `${low.slice(0, -2)}e`);
  });

  // 4) Präposition + Sie / Ihnen
  s = s.replace(/\b(für|auf|über|gegen|ohne|um|durch)\s+Sie\b/gi, '$1 dich');
  s = s.replace(/\b(mit|bei|von|zu|nach|vor|aus)\s+Ihnen\b/gi, '$1 dir');

  // 5) Verbleibende formelle Pronomen (Ihnen, Ihr/Ihre/Ihren/Ihrem/Ihrer/Ihres)
  const pronounMap = {
    Ihnen: 'dir',
    Ihren: 'deinen',
    Ihrem: 'deinem',
    Ihrer: 'deiner',
    Ihres: 'deines',
    Ihre: 'deine',
    Ihr: 'dein'
  };
  s = s.replace(/(^|[.!?]\s+)\b(Ihnen|Ihren|Ihrem|Ihrer|Ihres|Ihre|Ihr)\b/g, (_, prefix, p) => {
    const repl = pronounMap[p];
    return `${prefix}${repl.charAt(0).toUpperCase() + repl.slice(1)}`;
  });
  s = s.replace(/\b(Ihnen|Ihren|Ihrem|Ihrer|Ihres|Ihre|Ihr)\b/g, (_, p) => pronounMap[p]);

  return s;
}

const POKEMON_NAME_EXCLUDE_DE = new Set(['Klang']);
const POKEMON_NAMES_EN_DE = new Map([
  ['Slowpoke', 'Flegmon'],
  ['Slowbro', 'Lahmus'],
  ['Slowking', 'Laschoking'],
  ['Deino', 'Kapuno'],
  ['Inteleon', 'Intelleon'],
  ['Starly', 'Staralili'],
  ['Eevee', 'Evoli'],
  ['Bergmite', 'Arktip'],
  ['Sandshrew', 'Sandan'],
  ['Skarmory', 'Panzaeron'],
  ['Delibird', 'Botogel'],
  ['Chingling', 'Klingplim'],
  ['Magikarp', 'Karpador'],
  ['Glalie', 'Firnontor'],
  ['Tornadus', 'Boreos'],
  ['Thundurus', 'Voltolos'],
  ['Landorus', 'Demeteros'],
  ['Falinks', 'Legios'],
  ['Minior', 'Meteno'],
  ['Breloom', 'Kapilz'],
  ['Ludicolo', 'Kappalores'],
  ['Swinub', 'Quiekel'],
  ['Cetoddle', 'Flaniwal']
]);
let POKEMON_NAMES_EN_DE_REGEX = null;

function rebuildPokemonNamesRegex() {
  const keys = [...POKEMON_NAMES_EN_DE.keys()].sort((a, b) => b.length - a.length);
  POKEMON_NAMES_EN_DE_REGEX = keys.length > 0
    ? new RegExp(`(?<![A-Za-zÄÖÜäöüß])(${keys.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![A-Za-zÄÖÜäöüß])`, 'g')
    : null;
}
rebuildPokemonNamesRegex();

async function loadPokemonNamesEnToDe() {
  const raw = await fetchTextWithTimeout('https://pokemon-go-api.github.io/pokemon-go-api/api/pokedex.json', 12000);
  if (!raw) return;
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return;
    let added = 0;
    let addedMoves = 0;
    const registerMoveObj = (mvObj, kind) => {
      if (!mvObj || typeof mvObj !== 'object') return;
      const en = String(mvObj?.names?.English || '').trim();
      const de = String(mvObj?.names?.German || '').trim();
      const type = String(mvObj?.type?.names?.German || '').trim();
      const key = normalizeMoveLookupKey(en);
      if (!key || !de) return;
      if (!MOVES_EN_DE_META.has(key)) {
        MOVES_EN_DE_META.set(key, { de, type, kind });
        addedMoves++;
      } else if (type && !MOVES_EN_DE_META.get(key).type) {
        MOVES_EN_DE_META.get(key).type = type;
      }
    };
    for (const p of list) {
      const en = String(p?.names?.English || '').trim();
      const de = String(p?.names?.German || '').trim();
      if (en && de && en !== de && en.length >= 3 && !POKEMON_NAME_EXCLUDE_DE.has(en)) {
        if (!POKEMON_NAMES_EN_DE.has(en)) {
          POKEMON_NAMES_EN_DE.set(en, de);
          added++;
        }
      }
      for (const mk of ['quickMoves', 'eliteQuickMoves']) {
        if (p?.[mk] && typeof p[mk] === 'object') Object.values(p[mk]).forEach(m => registerMoveObj(m, 'fast'));
      }
      for (const mk of ['cinematicMoves', 'eliteCinematicMoves']) {
        if (p?.[mk] && typeof p[mk] === 'object') Object.values(p[mk]).forEach(m => registerMoveObj(m, 'charged'));
      }
    }
    rebuildPokemonNamesRegex();
    console.log(`Loaded ${POKEMON_NAMES_EN_DE.size} EN->DE Pokémon names (+${added}) & ${MOVES_EN_DE_META.size} moves (+${addedMoves}) from pokedex.json.`);
  } catch {}
}

function replacePokemonNamesEnToDe(text) {
  let s = String(text || '');
  if (!s) return s;
  if (POKEMON_NAMES_EN_DE_REGEX) {
    s = s.replace(POKEMON_NAMES_EN_DE_REGEX, (m) => POKEMON_NAMES_EN_DE.get(m) || m);
  }
  return s;
}

function postCleanGermanText(text) {
  let cleaned = replacePokemonNamesEnToDe(String(text || ''))
    .replace(/\bGemeinschaftstag\b/gi, 'Community Day')
    .replace(/\bBuddy-?Herzen\b/gi, 'Kumpel-Herzen')
    .replace(/\bKöder\b/gi, 'Lockmodule')
    .replace(/\bTrades\b/g, 'Tausche')
    .replace(/\bzum\s+Fangen\b/gi, 'beim Fangen')
    .replace(/\bUnd noch mehr Leckereien!?/gi, 'Und noch mehr Extras!')
    .replace(/\bA\s+Premium[- ]Kampf-Pass\b/gi, 'Premium Kampf-Pass')
    .replace(/^(?:A|An)\s+(?=[A-ZÄÖÜ])/, '')
    .replace(/\b(?:von\s+Spinning|durch\s+das\s+Drehen\s+von)\s+Gym\s+Photo\s+Discs\b/gi, 'beim Drehen der Fotoscheiben von Arenen')
    .replace(/\bdurch\s+das\s+Drehen\s+von\s+Pok[eé]Stop-\s+und\s+Gym-Foto-Discs\b/gi, 'beim Drehen von PokéStop- und Arena-Fotoscheiben')
    .replace(/\bGym-Foto-Discs\b/gi, 'Arena-Fotoscheiben')
    .replace(/\bFitnessstudios\b/gi, 'Arenen')
    .replace(/\bFitnessstudio\b/gi, 'Arena')
    .replace(/\bGoldene?\s+Razz-?Beere(n)?\b/gi, (_, p) => `Goldene Himmihbeere${p || ''}`)
    .replace(/\bSilberne?\s+Pinap-?Beere(n)?\b/gi, (_, p) => `Silberne Sananabeere${p || ''}`)
    .replace(/\bRazz-?Beere(n)?\b/gi, (_, p) => `Himmihbeere${p || ''}`)
    .replace(/\bPinap-?Beere(n)?\b/gi, (_, p) => `Sananabeere${p || ''}`)
    .replace(/\bNanab-Beere(n)?\b/gi, (_, p) => `Nanabbeere${p || ''}`)
    .replace(/\bim\s+5-Sterne-Hotel\s+Raid-Kämpfe\b/gi, 'in 5-Sterne-Raids')
    .replace(/\bim\s+5-Sterne-Raid-Kämpfe\b/gi, 'in 5-Sterne-Raids')
    .replace(/\bKleinere\s+Schauer:/gi, 'Meteno-Schauer:')
    .replace(/\bnach\s+mindestens\s+einmal\s+Mega\s+Evolving\b/gi, 'nach mindestens einer Mega-Entwicklung von')
    .replace(/\bMega\s+Evolving\b/gi, 'Mega-Entwicklung von')
    .replace(/\beinen\s+glänzenden\b/gi, 'ein Schillerndes')
    .replace(/\b(glänzend)([a-zäöüß]*)\b/gi, (_, stem, suf) => `${/^[A-ZÄÖÜ]/.test(stem) ? 'Schillernd' : 'schillernd'}${suf}`)
    .replace(/\bGreat\s+League\b/gi, 'Superliga')
    .replace(/\bGroße\s+Liga\b/gi, 'Superliga')
    .replace(/\bUltra\s+League\b/gi, 'Hyperliga')
    .replace(/\bMaster\s+League\b/gi, 'Meisterliga')
    .replace(/\bSpotlight\s+Hour\b/gi, 'Rampenlicht-Stunde')
    .replace(/\bRaid\s+Hour\b/gi, 'Raid-Stunde')
    .replace(/\bHatch\s+Day\b/gi, 'Schlüpf-Tag')
    .replace(/\bMax\s+Monday\b/gi, 'Dyna-Montag')
    .replace(/\bAlolan\s+([A-ZÄÖÜ])/g, 'Alola-$1')
    .replace(/\bGalarian\s+([A-ZÄÖÜ])/g, 'Galar-$1')
    .replace(/\bHisuian\s+([A-ZÄÖÜ])/g, 'Hisui-$1')
    .replace(/\bPaldean\s+([A-ZÄÖÜ])/g, 'Paldea-$1')
    .replace(/\bGigantamax\s+([A-ZÄÖÜ])/g, 'Gigadynamax-$1')
    .replace(/\bDynamax\s+([A-ZÄÖÜ])/g, 'Dynamax-$1')
    .replace(/\bShadow\s+Raids\b/gi, 'Crypto-Raids')
    .replace(/\bShadow\s+([A-ZÄÖÜ])/g, 'Crypto-$1')
    .replace(/\bMega\s+Raids\b/gi, 'Mega-Raids')
    .replace(/\bMega\s+(?!Energie\b|Energy\b|Edition\b|Evolving\b|Entwicklung\b|Catch\b)([A-ZÄÖÜ])/g, 'Mega-$1')
    .replace(/\bTherian\s+Formes\b/gi, 'Tiergeistformen')
    .replace(/\bTherian\s+Forme\b/gi, 'Tiergeistform')
    .replace(/\bIncarnate\s+Formes\b/gi, 'Inkarnationsformen')
    .replace(/\bIncarnate\s+Forme\b/gi, 'Inkarnationsform')
    .replace(/\bOrigin\s+Formes\b/gi, 'Urformen')
    .replace(/\bOrigin\s+Forme\b/gi, 'Urform')
    .replace(/\bEin\s+Super-Brutmaschine\b/gi, 'Eine Super-Brutmaschine')
    .replace(/\bEin\s+Ei-Brutmaschine\b/gi, 'Eine Ei-Brutmaschine')
    .replace(/\bEin\s+Zeitgesteuerte\s+Brutmaschine\b/gi, 'Eine zeitgesteuerte Brutmaschine')
    .replace(/\s+(?:[–—-]\s*)?(\d+)\s*PTS\b/gi, ' – $1 Pkt.')
    .replace(/\s+/g, ' ')
    .trim();
  return convertSieToDuGerman(cleaned);
}

function dedupeSingularPluralBonuses(list) {
  const canon = (line) => String(line || '')
    .toLowerCase()
    .replace(/[-‑]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\b(premium\s+kampf\s+p)ässe\b/g, '$1ass')
    .replace(/\b(fern\s+raid\s+p)ässe\b/g, '$1ass')
    .replace(/\b(raid\s+p)ässe\b/g, '$1ass')
    .replace(/\b(sonderbonbon)s\b/g, '$1')
    .replace(/\b(brutmaschine)n\b/g, '$1')
    .replace(/\b(glücks\s+ei)er\b/g, '$1')
    .replace(/\b(sternenstück)e\b/g, '$1')
    .replace(/\b(himmihbeere)n\b/g, '$1')
    .replace(/\b(sananabeere)n\b/g, '$1')
    .trim();
  const isPlural = (line) => canon(line) !== String(line || '').toLowerCase().replace(/[-‑]+/g, ' ').replace(/\s+/g, ' ').trim();
  const out = [];
  const idxByKey = new Map();
  for (const item of (Array.isArray(list) ? list : [])) {
    const key = canon(item);
    if (!key) continue;
    if (!idxByKey.has(key)) {
      idxByKey.set(key, out.length);
      out.push(item);
    } else if (isPlural(item)) {
      out[idxByKey.get(key)] = item;
    }
  }
  return out;
}

async function translateTextEnToDe(rawText, cache) {
  const fullSrc = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!fullSrc) return '';
  const rankPrefM = fullSrc.match(/^(\((?:Ab\s+Pass-Rang\s+\d+|GO-Pass\s+Meilenstein)\)\s*)(.+)$/i);
  const rankPrefix = rankPrefM ? rankPrefM[1] : '';
  const src = rankPrefM ? rankPrefM[2].trim() : fullSrc;
  if (!src) return fullSrc;

  // 1) Exakte kuratierte Pokémon-GO-Phrasen haben immer Vorrang (überschreiben auch alten Cache)
  const exactPhrase = applyPogoPhraseRulesDe(src);
  if (exactPhrase) {
    cache[src] = exactPhrase;
    return rankPrefix + exactPhrase;
  }

  if (cache[src]) {
    const cleaned = postCleanGermanText(cache[src]);
    cache[src] = cleaned;
    return rankPrefix + cleaned;
  }
  if (inFlightTranslations.has(src)) return rankPrefix + (await inFlightTranslations.get(src));

  const job = (async () => {
    // Punkte-Suffix wie "Catch 10 Water-type Pokémon 100 PTS" sauber abtrennen -> "… – 100 Pkt."
    let coreSrc = src;
    let ptsSuffix = '';
    const ptsM = coreSrc.match(/^(.+?)\s+(\d+)\s*PTS$/i);
    if (ptsM) {
      coreSrc = ptsM[1].trim();
      ptsSuffix = ` – ${ptsM[2]} Pkt.`;
    }

    // Schütze Pokémon-GO-Fachbegriffe per Platzhalter vor maschineller Fehl-Übersetzung
    const tokens = [];
    let masked = coreSrc;
    for (const [re, deTerm] of POGO_GLOSSARY_EN_DE) {
      masked = masked.replace(re, () => {
        const idx = tokens.length;
        tokens.push(deTerm);
        return `PGTERM${idx}END`;
      });
    }
    if (POKEMON_NAMES_EN_DE_REGEX) {
      masked = masked.replace(POKEMON_NAMES_EN_DE_REGEX, (match) => {
        const deName = POKEMON_NAMES_EN_DE.get(match);
        if (!deName) return match;
        const idx = tokens.length;
        tokens.push(deName);
        return `PGTERM${idx}END`;
      });
    }

    let translated = null;
    // Wenn nach dem Glossar kaum noch englischer Text übrig ist, direkt einsetzen
    const stripped = masked.replace(/PGTERM\d+END/g, '').replace(/[^a-zA-Z]/g, '');
    if (stripped.length >= 2) {
      translated = await fetchGoogleTranslateDe(masked);
    }

    let finalStr = translated || masked;
    finalStr = finalStr.replace(/PGTERM\s*(\d+)\s*END/gi, (_, idx) => tokens[Number(idx)] ?? '');
    finalStr = postCleanGermanText(finalStr) + ptsSuffix;

    if (translated || stripped.length < 2) {
      cache[src] = finalStr;
    }
    return finalStr;
  })();

  inFlightTranslations.set(src, job);
  try {
    return rankPrefix + (await job);
  } finally {
    inFlightTranslations.delete(src);
  }
}

async function translateResearchLineEnToDe(rawLine, cache) {
  const clean = String(rawLine || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const m = clean.match(/^(.+?)\s+(POSSIBLE\s+REWARDS|REWARDS?)\s+(.+)$/i);
  if (!m) {
    const stepM = clean.match(/^(\(Schritt\s+\d+(?:\/\d+)?\)\s+)(.+)$/);
    if (stepM) {
      const restDe = await translateTextEnToDe(stepM[2].trim(), cache);
      return `${stepM[1]}${restDe}`;
    }
    return translateTextEnToDe(clean, cache);
  }
  const taskRaw = m[1].trim();
  const sep = m[2].toUpperCase();
  const rewardPart = m[3].trim();
  let taskDe;
  if (/^\?+$/.test(taskRaw) || /^Abschluss(?:-Belohnung|\s+Schritt\s+\d+(?:\/\d+)?)$/.test(taskRaw)) {
    taskDe = taskRaw;
  } else {
    const stepM = taskRaw.match(/^(\(Schritt\s+\d+(?:\/\d+)?\)\s+)(.+)$/);
    if (stepM) {
      const bodyDe = await translateTextEnToDe(stepM[2].trim(), cache);
      taskDe = `${stepM[1]}${bodyDe}`;
    } else {
      taskDe = await translateTextEnToDe(taskRaw, cache);
    }
  }
  // Begegnungen (Max CP / Min CP) & Mega Energy unverändert lassen, damit das Frontend Pokémon-Kacheln & Mega-Energie sauber auflöst
  if (/Max CP\s+\d+/i.test(rewardPart) || /Mega\s+Energy/i.test(rewardPart)) {
    return `${taskDe} ${sep} ${rewardPart}`;
  }
  const rewardDe = await translateTextEnToDe(rewardPart, cache);
  return `${taskDe} ${sep} ${rewardDe}`;
}

async function main() {
  await loadPokemonNamesEnToDe();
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

  // Bestehenden Übersetzungs-Cache laden, um unnötige API-Anfragen zu vermeiden
  let translationCache = {};
  if (fs.existsSync(OUT_PATH)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'));
      if (prev && typeof prev.translations === 'object' && prev.translations) {
        translationCache = { ...prev.translations };
      }
    } catch {}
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
        spawnGroups: [],
        featuredMoves: [],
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
        (Array.isArray(parsed.spawnGroups) && parsed.spawnGroups.length >= 2) ||
        (Array.isArray(parsed.featuredMoves) && parsed.featuredMoves.length > 0) ||
        parsed.raids.length > 0 ||
        parsed.eggs.length > 0 ||
        parsed.research.length > 0;
      if (hasAny || ev.name || parsed.pageTitle) {
        const sourceTitle = String(parsed.pageTitle || ev.name || '').trim();
        delete parsed.pageTitle;
        if (sourceTitle) {
          parsed.titleEn = sourceTitle;
          const titleDe = await translateTextEnToDe(sourceTitle, translationCache);
          parsed.titleDe = titleDe || sourceTitle;
        } else {
          parsed.titleDe = '';
        }
        parsed.freeBonuses = dedupeSingularPluralBonuses(await Promise.all(parsed.freeBonuses.map(b => translateTextEnToDe(b, translationCache))));
        parsed.deluxeBonuses = dedupeSingularPluralBonuses(await Promise.all(parsed.deluxeBonuses.map(b => translateTextEnToDe(b, translationCache))));
        parsed.research = await Promise.all(parsed.research.map(r => translateResearchLineEnToDe(r, translationCache)));
        if (Array.isArray(parsed.spawnGroups) && parsed.spawnGroups.length >= 2) {
          const alreadyDeGroupRe = /^(?:(?:Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonntag)\b|Rauch(?:-Begegnungen|\s*\(Ticket\))?$|Alle Habitate$|Mächtige Pokémon(?:\s*·.*)?$|Wild-Spawns$)/i;
          parsed.spawnGroups = await Promise.all(parsed.spawnGroups.map(async (g) => {
            const rawLbl = String(g?.label || '').trim();
            const labelDe = (!rawLbl || alreadyDeGroupRe.test(rawLbl))
              ? rawLbl
              : await translateTextEnToDe(rawLbl, translationCache);
            const out = { label: labelDe || rawLbl, pokemon: Array.isArray(g.pokemon) ? g.pokemon : [] };
            if (g.schedule) out.schedule = g.schedule;
            if (g.kind) out.kind = g.kind;
            return out;
          }));
        } else {
          delete parsed.spawnGroups;
        }
        if (!Array.isArray(parsed.featuredMoves) || parsed.featuredMoves.length === 0) {
          delete parsed.featuredMoves;
        }
        eventsMap[id] = parsed;
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  // Deterministische Key-Sortierung, damit asynchrone Worker-Reihenfolge keine unnötigen Diffs erzeugt
  const sortedEventsMap = Object.fromEntries(
    Object.entries(eventsMap).sort(([a], [b]) => a.localeCompare(b))
  );

  // Cache auf max. 800 Einträge begrenzen, damit die JSON kompakt bleibt
  const cacheEntries = Object.entries(translationCache);
  const trimmedCache = Object.fromEntries(cacheEntries.slice(-800));

  // Wenn sich an den Event-Daten inhaltlich nichts geändert hat, Datei unverändert lassen (kein Noise-Commit)
  if (fs.existsSync(OUT_PATH)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'));
      const prevSortedEvents = prev?.events && typeof prev.events === 'object'
        ? Object.fromEntries(Object.entries(prev.events).sort(([a], [b]) => a.localeCompare(b)))
        : null;
      if (prevSortedEvents && JSON.stringify(prevSortedEvents) === JSON.stringify(sortedEventsMap)) {
        console.log(`No content changes in ${Object.keys(sortedEventsMap).length} event details – skipping write.`);
        return;
      }
    } catch {}
  }

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  const payload = {
    updatedAt: new Date().toISOString(),
    source: 'leekduck+scrapedduck+de',
    count: Object.keys(sortedEventsMap).length,
    translations: trimmedCache,
    events: sortedEventsMap
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`Wrote ${payload.count} event details (${scrapedOk} LeekDuck pages parsed, ${Object.keys(trimmedCache).length} DE translations cached) -> ${OUT_PATH}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
