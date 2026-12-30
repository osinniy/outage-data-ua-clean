'use strict';

// Backup-source recovery ported from uapowerguardkit/outage-data-ua
// (plugins/regions/shared/backup.js at HEAD, PRs #57/#58/#59), adapted to
// the clean repo: CommonJS, only the four DTEK regions, plain HTTPS fetch
// instead of createRegionalHttp, and a synthesized fact.update string
// (the clean consumer rejects the original null update).

const { isDeepStrictEqual } = require('node:util');
const { latestBulletin } = require('./emergency-status');

function pad2(n) {
  return String(n).padStart(2, '0');
}

const kyivParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function partsAt(ms) {
  return Object.fromEntries(kyivParts.formatToParts(new Date(ms))
    .filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
}

// Advance the Kyiv calendar date, including days that span 23 or 25 hours.
function kyivDates(now = Date.now()) {
  const { year, month, day } = partsAt(now);
  return [0, 1].map(offset => new Date(Date.UTC(year, month - 1, day + offset)).toISOString().slice(0, 10));
}

// Unix epoch (seconds) of Kyiv midnight for a calendar date.
function kyivMidnightEpoch(year, month, day) {
  const wall = Date.UTC(year, month - 1, day);
  let instant = wall;
  for (let i = 0; i < 4; i++) {
    const p = partsAt(instant);
    const correction = wall - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    if (correction === 0) break;
    instant += correction;
  }
  return Math.round(instant / 1000);
}

// "dd.mm.yyyy HH:mm" in Europe/Kyiv, the shape clean fact.update uses.
function kyivUpdateString(now) {
  const { year, month, day, hour, minute } = partsAt(now);
  return `${pad2(day)}.${pad2(month)}.${year} ${pad2(hour)}:${pad2(minute)}`;
}

const standardGroups = Object.freeze(Array.from({ length: 12 }, (_, i) => `${Math.floor(i / 2) + 1}.${i % 2 + 1}`));
const numbered = n => Array.from({ length: n }, (_, i) => `${i + 1}.1`);
const expectedGroups = {
  kyiv: numbered(60),
  'kyiv-region': standardGroups,
  dnipro: numbered(18),
  odesa: standardGroups,
};

const groupKeyPattern = /^GPV\d+\.\d+$/;

function requireValid(condition) {
  if (!condition) throw new Error('Invalid backup schedule');
}

function isObject(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

function readDay(schedule, groups, date) {
  return Object.fromEntries(groups.map(group => {
    const slots = schedule[group][date];
    requireValid(slots && Object.keys(slots).length === 48);
    const halves = Array.from({ length: 48 }, (_, i) => {
      const value = slots[pad2(Math.floor(i / 2)) + (i % 2 ? ':30' : ':00')];
      requireValid(value === 1 || value === 2);
      return value === 2 ? 'off' : 'on';
    });
    return [group, halves];
  }));
}

function warning(status, flag) {
  if (status === 'active') return [true, 'Екстрені відключення. Плановий графік не діє.'];
  if (status === 'partial') return [null, 'На частині території діють екстрені відключення. Графік може не діяти.'];
  if (status === 'disruption') return [null, 'Повідомлено про аварію або масові відключення. Графік може не діяти.'];
  if (flag === null || (status === 'cleared' && flag)) return [null, 'Статус екстрених відключень суперечливий. Графік може не діяти.'];
  if (flag) return [true, 'Екстрені відключення. Плановий графік не діє.'];
  return [false, status === 'cleared' ? 'Відновлено планові графіки. Резервні дані.' : 'Плановий графік із резервного джерела.'];
}

// Two half-hour states of one hour is the common hour state.
function hourState(first, second) {
  if (first === second) return first === 'on' ? 'yes' : 'no';
  if (first === 'off') return 'first';
  return 'second';
}

function groupHours(halves) {
  const hours = {};
  for (let i = 0; i < halves.length; i += 2) {
    hours[i / 2 + 1] = hourState(halves[i], halves[i + 1]);
  }
  return hours;
}

const WEEKDAYS = ['1', '2', '3', '4', '5', '6', '7'];

function sortGroupKeys(keys) {
  const sortKey = k => k.match(/\d+/g).map(Number);
  return [...keys].sort((a, b) => {
    const [a1, a2 = 0] = sortKey(a); const [b1, b2 = 0] = sortKey(b);
    return a1 - b1 || a2 - b2;
  });
}

function buildPreset(groupKeys, update) {
  const timeZone = {};
  for (let h = 0; h < 24; h++) timeZone[String(h + 1)] = [`${pad2(h)}-${pad2(h + 1)}`, `${pad2(h)}:00`, `${pad2(h + 1)}:00`];
  const keys = sortGroupKeys(groupKeys);
  return {
    days: { 1: 'Понеділок', 2: 'Вівторок', 3: 'Середа', 4: 'Четвер', 5: "П'ятниця", 6: 'Субота', 7: 'Неділя' },
    days_mini: { 1: 'Пн', 2: 'Вт', 3: 'Ср', 4: 'Чт', 5: 'Пт', 6: 'Сб', 7: 'Нд' },
    sch_names: Object.fromEntries(keys.map(k => [k, `Черга ${k.slice(3)}`])),
    time_zone: timeZone,
    time_type: {
      yes: 'Світло є',
      maybe: 'Можливо відключення',
      no: 'Світла немає',
      first: 'Світла не буде перші 30 хв.',
      second: 'Світла не буде другі 30 хв',
      mfirst: 'Світла можливо не буде перші 30 хв.',
      msecond: 'Світла можливо не буде другі 30 хв',
    },
    // No weekly schedule is published by the backup source. Groups and
    // weekdays keep the common nesting with explicit empty days, so the
    // absent hours are not passed off as a real state.
    data: Object.fromEntries(keys.map(k => [k, Object.fromEntries(WEEKDAYS.map(d => [d, {}]))])),
    updateFact: update,
  };
}

// Historical preset.data groups of the original HEAD filler. Clean's
// primary-era preset.data holds exactly these groups on top of the
// current ones; the union with the existing preset below keeps that set.
function historicalPresetGroups(region) {
  if (region !== 'kyiv' && region !== 'dnipro') return [];
  const historical = standardGroups.filter(g => g.endsWith('.2'));
  if (region === 'dnipro') historical.push(...standardGroups.map(g => String(1000 + Number(g))));
  return historical.map(g => 'GPV' + g);
}

function convertBackup(region, keys, source, bulletin, now, existingPreset) {
  const groups = expectedGroups[region];
  const [today, tomorrow] = kyivDates(now);
  requireValid(Array.isArray(groups) && isObject(source) && source.date_today === today &&
    Array.isArray(source.regions) && Array.isArray(keys) &&
    keys.length === (region === 'dnipro' ? 2 : 1) && new Set(keys).size === keys.length);
  const rows = keys.map(key => {
    const matches = source.regions.filter(r => isObject(r) && r.cpu === key);
    requireValid(typeof key === 'string' && key && matches.length === 1 && typeof matches[0].emergency === 'boolean');
    return matches[0];
  });
  const { schedule, emergency } = rows[0];
  requireValid(isObject(schedule));
  requireValid(rows.every(r => isDeepStrictEqual(schedule, r.schedule)));
  requireValid(Object.keys(schedule).length === groups.length && groups.every(g => schedule[g]));
  const days = { [today]: readDay(schedule, groups, today) };
  if (groups.some(g => Object.hasOwn(schedule[g], tomorrow))) {
    requireValid(source.date_tomorrow === tomorrow);
    days[tomorrow] = readDay(schedule, groups, tomorrow);
  }
  const flag = rows.every(r => r.emergency === emergency) ? emergency : null;
  const [resolved, attention] = warning(bulletin, flag);
  const update = kyivUpdateString(now);
  const fact = {
    data: Object.fromEntries(Object.entries(days).map(([date, rowsByGroup]) =>
      [kyivMidnightEpoch(...date.split('-').map(Number)),
        Object.fromEntries(Object.entries(rowsByGroup).map(([group, halves]) => ['GPV' + group, groupHours(halves)]))])),
    update,
    today: kyivMidnightEpoch(...today.split('-').map(Number)),
  };
  // Current groups always carry real factual data above. Historical
  // preset.data groups get explicit empty days only, never intervals.
  const presetKeys = new Set([
    ...groups.map(g => 'GPV' + g),
    ...historicalPresetGroups(region),
  ]);
  const existingNames = {};
  if (isObject(existingPreset)) {
    if (isObject(existingPreset.data)) {
      // Reconcile against clean's existing preset instead of only the
      // original lists, so published image paths keep their groups.
      for (const key of Object.keys(existingPreset.data)) {
        if (groupKeyPattern.test(key)) presetKeys.add(key);
      }
    }
    if (isObject(existingPreset.sch_names)) {
      for (const [key, value] of Object.entries(existingPreset.sch_names)) {
        if (groupKeyPattern.test(key) && typeof value === 'string' && value.trim()) existingNames[key] = value;
      }
    }
  }
  const preset = buildPreset(presetKeys, update);
  // Preserve primary-era sch_names verbatim (including groups that have a
  // name but no preset.data entry, and dnipro "ЦЕК" labels). preset.data
  // deliberately stays at the primary-era set above: the clean renderer
  // derives expected images from preset.data keys.
  for (const [key, value] of Object.entries(existingNames)) preset.sch_names[key] = value;
  preset.sch_names = Object.fromEntries(sortGroupKeys(Object.keys(preset.sch_names))
    .map(k => [k, preset.sch_names[k]]));
  return { fact, preset, attention, backup: { emergency: resolved, bulletin } };
}

const MAX_BACKUP_BODY_BYTES = 8_000_000;
const BACKUP_TIMEOUT_MS = 15_000;

async function download(region, source) {
  requireValid(typeof source === 'string' && source && new URL(source).protocol === 'https:');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BACKUP_TIMEOUT_MS);
  try {
    const response = await fetch(source, { redirect: 'error', signal: controller.signal });
    requireValid(response.status === 200);
    const contentLength = Number(response.headers?.get('content-length'));
    requireValid(!(Number.isFinite(contentLength) && contentLength > MAX_BACKUP_BODY_BYTES));
    const body = await response.text();
    requireValid(body.length <= MAX_BACKUP_BODY_BYTES);
    return body;
  } finally {
    clearTimeout(timer);
  }
}

async function loadBackup(region, config, read = download, existingPreset) {
  requireValid(Object.hasOwn(expectedGroups, region));
  const parsedConfig = JSON.parse(config);
  requireValid(isObject(parsedConfig) && typeof parsedConfig.schedule === 'string' && parsedConfig.schedule &&
    isObject(parsedConfig.keys));
  const { schedule, notices, keys } = parsedConfig;
  const [body, html] = await Promise.all([
    read(region, schedule),
    read(region, notices).catch(() => ''),
  ]);
  const now = Date.now();
  return convertBackup(region, keys[region], JSON.parse(body), latestBulletin(html, region, now), now, existingPreset);
}

module.exports = {
  standardGroups,
  expectedGroups,
  pad2,
  kyivDates,
  kyivMidnightEpoch,
  kyivUpdateString,
  convertBackup,
  loadBackup,
  download,
};
