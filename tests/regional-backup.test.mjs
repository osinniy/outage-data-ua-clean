import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classify, latestBulletin } = require('../scripts/lib/emergency-status.js');
const { convertBackup, loadBackup, standardGroups } = require('../scripts/lib/backup.js');

const root = fileURLToPath(new URL('../', import.meta.url));
const now = Date.parse('2026-05-01T08:00:00Z');
const todayEpoch = Date.parse('2026-04-30T21:00:00Z') / 1000;

const slotsWith = value => Object.fromEntries(Array.from({ length: 48 }, (_, i) =>
  [`${String(Math.floor(i / 2)).padStart(2, '0')}${i % 2 ? ':30' : ':00'}`, value(i)]));
const scheduleFor = (groups, dates, value) => Object.fromEntries(groups.map(g =>
  [g, Object.fromEntries(dates.map(date => [date, slotsWith(value)]))]));

test('city and adjacent districts have separate scopes', () => {
  const text = 'Київ, а також Бучанський та Броварський райони області: застосовано екстрені відключення';
  assert.equal(classify(text, 'kyiv'), 'active');
  assert.equal(classify(text, 'kyiv-region'), 'partial');
  assert.equal(classify(text, 'odesa'), null);
  assert.equal(classify('Київщина: у частині області екстрені відключення скасовані', 'kyiv-region'), null);
  assert.equal(classify('Дніпро та Дніпровський район: тривають екстрені відключення', 'dnipro'), 'partial');
  assert.equal(classify('Одещина: сталися масові відключення', 'odesa'), 'disruption');
});

test('latest relevant bulletin wins, regardless of order, without inferring a cancellation from silence', () => {
  const post = (offset, text) => '<div data-post="1"><time datetime="' + new Date(now + offset).toISOString() +
    '"></time><div class="js-message_text">Київ: ' + text + '</div></div>';
  const active = 'введені екстрені відключення';
  const html = post(-1000, 'екстрені відключення скасовані') + post(-2000, active) + post(1000, active);
  assert.equal(latestBulletin(html, 'kyiv', now), 'cleared');
  assert.equal(latestBulletin(html, 'kyiv', now + 2000), 'active');
  assert.equal(latestBulletin(html, 'kyiv', now + 86402000), 'unknown');
  assert.equal(latestBulletin(html, 'kyiv-region', now), 'unknown');
});

test('backup requires the exact day, groups and half-hours and rejects ambiguous regional records', () => {
  const schedule = scheduleFor(standardGroups, ['2026-05-01'], i => i % 2 + 1);
  const source = { date_today: '2026-05-01', regions: [{ cpu: 'area', schedule, emergency: false }] };
  const parse = () => convertBackup('odesa', ['area'], source, 'active', now);
  const result = parse();
  assert.equal(result.backup.emergency, true);
  assert.equal(result.fact.today, todayEpoch);
  // Clean consumers require a Kyiv "dd.mm.yyyy HH:MM" string, never null.
  assert.equal(result.fact.update, '01.05.2026 11:00');
  assert.equal(result.preset.updateFact, '01.05.2026 11:00');
  assert.equal(result.fact.data[todayEpoch]['GPV1.1'][1], 'second');
  assert.equal(Object.keys(result.fact.data[todayEpoch]).length, 12);
  assert.equal(Object.keys(result.preset.data).length, 12);
  source.regions.push(source.regions[0]);
  assert.throws(parse);
  source.regions.pop();
  source.date_today = '2026-04-30';
  assert.throws(parse);
  source.date_today = '2026-05-01';
  schedule['1.1']['2026-05-01']['00:30'] = 3;
  assert.throws(parse);
  delete schedule['1.1']['2026-05-01']['00:30'];
  assert.throws(parse);
  delete schedule['1.1'];
  assert.throws(parse);
});

test('historical Dnipro groups have empty weeks and no factual hours', () => {
  const groups = Array.from({ length: 18 }, (_, i) => `${i + 1}.1`);
  const schedule = scheduleFor(groups, ['2026-05-01'], () => 2);
  const keys = ['area', 'city'];
  const source = { date_today: '2026-05-01', regions: keys.map(cpu => ({ cpu, schedule, emergency: false })) };
  const { fact, preset } = convertBackup('dnipro', keys, source, 'unknown', now);
  assert.equal(Object.keys(fact.data[fact.today]).length, 18);
  assert.equal(fact.data[fact.today]['GPV1.1'][1], 'no');
  assert.equal(Object.keys(preset.data).length, 36);
  assert.equal(Object.keys(preset.sch_names).length, 36);
  for (let i = 1; i <= 6; i++) {
    for (const key of [`GPV${i}.2`, `GPV${1000 + i}.1`, `GPV${1000 + i}.2`]) {
      assert.equal(fact.data[fact.today][key], undefined);
      assert.deepEqual(preset.data[key], { 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {}, 7: {} });
    }
  }
  // Two keys with diverging schedules are ambiguous and must be rejected.
  source.regions[1].schedule = scheduleFor(groups, ['2026-05-01'], () => 1);
  assert.throws(() => convertBackup('dnipro', keys, source, 'unknown', now));
});

test('existing clean preset supplies sch_names and historical preset.data groups', () => {
  // Dnipro primary era: 48 sch_names (labels preserved, ЦЕК included),
  // 36 preset.data keys. Only the 18 current groups carry fact data.
  const dniproNames = {};
  const dniproData = {};
  for (let i = 1; i <= 18; i++) {
    dniproNames[`GPV${i}.1`] = `Черга ${i}.1`;
    dniproNames[`GPV${i}.2`] = `Черга ${i}.2`;
    dniproData[`GPV${i}.1`] = {};
    if (i <= 6) dniproData[`GPV${i}.2`] = {};
  }
  for (let i = 1; i <= 6; i++) {
    for (const sub of [1, 2]) {
      dniproNames[`GPV${1000 + i}.${sub}`] = `ЦЕК ${i}.${sub}`;
      dniproData[`GPV${1000 + i}.${sub}`] = {};
    }
  }
  const dniproGroups = Array.from({ length: 18 }, (_, i) => `${i + 1}.1`);
  const dniproSchedule = scheduleFor(dniproGroups, ['2026-05-01'], () => 1);
  const dniproSource = {
    date_today: '2026-05-01',
    regions: ['area', 'city'].map(cpu => ({ cpu, schedule: dniproSchedule, emergency: false })),
  };
  const dnipro = convertBackup('dnipro', ['area', 'city'], dniproSource, 'unknown', now,
    { sch_names: dniproNames, data: dniproData });
  assert.equal(Object.keys(dnipro.preset.sch_names).length, 48);
  assert.equal(dnipro.preset.sch_names['GPV1001.1'], 'ЦЕК 1.1');
  assert.equal(dnipro.preset.sch_names['GPV18.2'], 'Черга 18.2');
  assert.equal(Object.keys(dnipro.preset.data).length, 36);
  assert.equal(dnipro.preset.data['GPV18.2'], undefined);
  assert.deepEqual(dnipro.preset.data['GPV1001.1'], { 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {}, 7: {} });
  assert.equal(Object.keys(dnipro.fact.data[dnipro.fact.today]).length, 18);

  // Kyiv primary era: 120 sch_names, 66 preset.data keys (60 current + 1.2..6.2).
  const kyivNames = {};
  const kyivData = {};
  for (let i = 1; i <= 60; i++) {
    kyivNames[`GPV${i}.1`] = `Черга ${i}.1`;
    kyivNames[`GPV${i}.2`] = `Черга ${i}.2`;
    kyivData[`GPV${i}.1`] = {};
    if (i <= 6) kyivData[`GPV${i}.2`] = {};
  }
  const kyivGroups = Array.from({ length: 60 }, (_, i) => `${i + 1}.1`);
  const kyivSchedule = scheduleFor(kyivGroups, ['2026-05-01'], () => 1);
  const kyiv = convertBackup('kyiv', ['area'],
    { date_today: '2026-05-01', regions: [{ cpu: 'area', schedule: kyivSchedule, emergency: false }] },
    'unknown', now, { sch_names: kyivNames, data: kyivData });
  assert.equal(Object.keys(kyiv.preset.sch_names).length, 120);
  assert.equal(kyiv.preset.sch_names['GPV60.2'], 'Черга 60.2');
  assert.equal(Object.keys(kyiv.preset.data).length, 66);
  assert.equal(kyiv.preset.data['GPV60.2'], undefined);
  assert.deepEqual(kyiv.preset.data['GPV1.2'], { 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {}, 7: {} });
  assert.equal(Object.keys(kyiv.fact.data[kyiv.fact.today]).length, 60);
});

test('loadBackup downloads schedule and notices and keeps the emergency flag', async t => {
  t.mock.method(Date, 'now', () => now);
  const schedule = scheduleFor(standardGroups, ['2026-05-01'], i => (i === 0 ? 2 : 1));
  const source = { date_today: '2026-05-01', regions: [{ cpu: 'area', schedule, emergency: true }] };
  const config = JSON.stringify({ schedule: 'daily', notices: 'notices', keys: { odesa: ['area'] } });
  const bulletin = '<div data-post="1"><time datetime="' + new Date(now - 1000).toISOString() +
    '"></time><div class="js-message_text">Одещина: застосовано екстрені відключення</div></div>';
  const read = t.mock.fn(async (_region, url) => (url === 'daily' ? JSON.stringify(source) : bulletin));
  const load = () => loadBackup('odesa', config, read);
  const result = await load();
  assert.deepEqual(read.mock.calls.map(call => call.arguments), [['odesa', 'daily'], ['odesa', 'notices']]);
  assert.deepEqual(result.backup, { emergency: true, bulletin: 'active' });
  assert.equal(result.fact.data[result.fact.today]['GPV6.2'][1], 'first');
  assert.equal(Object.keys(result.preset.data).length, 12);
  delete schedule['6.2'];
  await assert.rejects(load(), /Invalid backup schedule/);
});

test('parser keeps the previous publication when the marker and backup are unavailable', async t => {
  const previous = {
    regionId: 'odesa',
    regionAffiliation: 'Одеса',
    lastUpdated: '2026-04-30T10:00:00.000Z',
    fact: { data: { [todayEpoch - 86400]: { 'GPV1.1': { 1: 'yes' } } }, update: '30.04.2026 10:00', today: todayEpoch - 86400 },
    preset: { sch_names: { 'GPV1.1': 'Черга 1.1' }, updateFact: '30.04.2026 10:00' },
    attention: null,
    lastUpdateStatus: { status: 'parsed', ok: true, code: 200, message: null, at: '2026-04-30T10:00:00.000Z', attempt: 3 },
    meta: { schemaVersion: '1.0.0', contentHash: 'a'.repeat(64), attentionHash: null },
  };
  for (const [name, backupConfig] of [['backup env empty', ''], ['backup env invalid', '{not json']]) {
    await t.test(name, async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'outage-backup-'));
      try {
        const input = path.join(dir, 'source.html');
        const output = path.join(dir, 'odesa.json');
        await writeFile(output, JSON.stringify(previous));
        await writeFile(input, '<html><body>no DisconSchedule markers</body></html>');
        const result = spawnSync(process.execPath,
          [path.join(root, 'scripts/parse_fact.js'), '--region', 'odesa', '--in', input, '--out', output],
          { encoding: 'utf8', env: { ...process.env, REGIONAL_BACKUP_CONFIG: backupConfig } });
        assert.equal(result.status, 0, result.stderr);
        const published = JSON.parse(await readFile(output, 'utf8'));
        assert.deepEqual(published.fact, previous.fact);
        assert.equal(published.lastUpdateStatus.ok, false);
        assert.equal(published.lastUpdateStatus.code, 422);
        assert.equal(published.lastUpdateStatus.attempt, 4);
        assert.equal(published.regionAffiliation, 'Одеса');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
