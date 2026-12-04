import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { inspect } from 'node:util';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { download, evidenceText, sha } from './sources.mjs';
import { expand, iso, json, parseAnnual, parseExtension, ruleFor, state, validDate, verifyLaw } from './calendar.mjs';
import { investigate, searchOfficial } from './deepseek.mjs';

const reportPath = 'stage-report.json';
const ledgerPath = 'data/events.json';
const read = async file => JSON.parse(await readFile(file, 'utf8'));
const save = async (path, value) => writeFile(path, json(value));
const [mode, ...args] = process.argv.slice(2);
const {values: opt} = parseArgs({args, options: { 'as-of': { type: 'string' }, 'year': {type: 'string'}, expectation: {type: 'string', default: 'present'} }});
const cutoff = opt['as-of'];
const year = +opt.year;
if (!validDate(cutoff) || !Number.isInteger(year) || year < 2020 || year > 2099 || !['present','absent','revision'].includes(opt.expectation)) throw Error('Invalid stage parameters');
const sortEvents = events => events.sort((a,b) => a.published_at.localeCompare(b.published_at) || Number(b.kind === 'law') - Number(a.kind === 'law') || a.year - b.year || a.id.localeCompare(b.id));

function parseDocument(kind, year, text) {
  const title = text.split('\n')[0];
  if (kind === 'annual' && title.includes(`国务院办公厅关于${year}年部分节假日安排的通知`)) return parseAnnual(text, year);
  if (kind === 'extension' && title.includes(`国务院办公厅关于延长${year}年春节假期的通知`) && year === 2020) return parseExtension(text, year);
  if (kind === 'law' && [2014, 2025].includes(year) && title.includes('全国年节及纪念日放假办法')) { verifyLaw(text, year); return null; }
  throw Error(`New or unsupported policy document needs review: ${kind} ${year}`);
}

async function collect(row) {
  const [kind, year, proposedDate, primary, secondary] = row;
  const [main, other] = await Promise.all([download(primary), download(secondary)]);
  const published_at = main.published;
  if (!published_at || !validDate(published_at)) throw Error(`Missing verifiable primary publication date: ${main.url}`);
  if (published_at > cutoff) throw Error(`Official publication ${published_at} is after cutoff ${cutoff}: ${main.url}`);
  if (proposedDate && proposedDate !== published_at) console.log(`Official publication metadata corrected the proposed date: ${proposedDate} -> ${published_at}`);
  if (main.url === other.url || main.title === '' || other.title === '') throw Error('Invalid source pairing');
  const mainText = evidenceText(main);
  const otherText = evidenceText(other);
  const data = parseDocument(kind, year, mainText);
  if (json(data) !== json(parseDocument(kind, year, otherText))) throw Error(`Official sources disagree: ${kind} ${year}`);
  const sources = [[main, mainText], [other, otherText]].map(([source, text], i) => ({
    role: i === 0 ? 'primary' : 'corroboration', url: source.url, evidence_sha256: sha(text), response_sha256: source.rawSha256, text,
  }));
  const id = sha(json([kind, year, published_at, main.url, data]));
  return { id, kind, year, published_at, sources, data };
}

async function archive(events) {
  await mkdir('data/evidence', {recursive: true});
  const serial = [];
  for (const event of sortEvents(events)) {
    const sources = [];
    for (const {text, ...source} of event.sources) {
      if (text) await writeFile(join('data/evidence', source.evidence_sha256 + '.txt'), text);
      const stored = await readFile(join('data/evidence', source.evidence_sha256 + '.txt'), 'utf8');
      if (sha(stored) !== source.evidence_sha256 || json(parseDocument(event.kind, event.year, stored)) !== json(event.data)) throw Error('Archived evidence differs from event');
      sources.push(source);
    }
    serial.push({...event, sources});
  }
  return serial;
}

export function editionsOverTime(events, limit = '9999-12-31') {
  const revisions = new Map();
  const history = [];
  const prefix = [];
  const ordered = sortEvents([...events]).filter(event => event.published_at <= limit);
  for (const date of [...new Set(ordered.map(item => item.published_at))]) {
    prefix.push(...ordered.filter(event => event.published_at === date));
    for (const [year, snapshot] of state(prefix)) {
      const previous = revisions.get(year);
      if (previous?.fingerprint === snapshot.fingerprint) continue;
      const calendar = {...snapshot.versionless, revision: (previous?.calendar.revision || 0) + 1, updated_at: `${date}T00:00:00+08:00`};
      const days = expand(calendar);
      const changed = previous ? Object.keys(days.days).filter(key => json(days.days[key]) !== json(previous.days.days[key])) : [];
      const {sources, fingerprint} = snapshot;
      history.push({year, revision: calendar.revision, effective_observation_date: date, changed_dates: changed, source_ids: sources.map(s => s.id)});
      revisions.set(year, { calendar, days, sources, fingerprint });
    }
  }
  return {revisions, history};
}

async function render(events, limit = cutoff) {
  const {revisions, history} = editionsOverTime(events, limit);
  if (!revisions.size) throw Error('No verified calendars to render');
  const dir = 'public/v1/CN';
  await rm(dir, {recursive: true, force: true});
  await mkdir(dir, {recursive: true});
  const index = {schema_version: 1, region: 'CN', years: []};
  for (const [year, {calendar, days, sources}] of [...revisions.entries()].sort(([a],[b]) => a-b)) {
    const refs = sources.map(({id, kind, year: target_year, published_at, sources: items}) => ({id, kind, target_year, published_at, sources: items}));
    const evidence_by_holiday = Object.fromEntries(calendar.holidays.map(h => [h.id, {
      statutory_dates: sources.filter(s => s.kind === 'law').map(s => s.id),
      schedule: sources.filter(s => s.kind === 'extension' ? s.data.id === h.id : s.kind === 'annual' && s.data.some(item => item.id === h.id && (
        item.work_dates.some(date => date.startsWith(`${year}-`)) || item.rest_ranges.some(([a,b]) => a <= iso(year,12,31) && b >= iso(year,1,1))
      ))).map(s => s.id),
    }]));
    const provenance = {schema_version: 1, year, revision: calendar.revision, sources: refs, evidence_by_holiday};
    const files = {};
    for (const [name, content] of [[`${year}.json`,calendar],[`${year}.days.json`,days],[`${year}.sources.json`,provenance]]) {
      await save(join(dir, name), content);
      files[name] = sha(json(content));
    }
    await save(join('public', `${year}.json`), calendar);
    index.years.push({year, revision: calendar.revision, updated_at: calendar.updated_at, files});
  }
  await save(join(dir, 'index.json'), index);
  await save(join(dir, 'revisions.json'), history);
  console.log(`Validated years: ${index.years.map(item => `${item.year} (r${item.revision})`).join(', ')}`);
  return index;
}

if (mode === 'build') {
  await render(await archive(await read(ledgerPath)));
} else if (mode === 'stage') {
  const previousEvents = await read(ledgerPath).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  if (previousEvents.some(event => event.published_at > cutoff)) throw Error('Workspace contains events newer than the historical cutoff');
  const report = {year, cutoff, traces: [], rejected: [], starting_events: previousEvents.length};
  const discovered = new Map(previousEvents.map(e => [`${e.kind}/${e.year}`, e]));
  const previous = state(previousEvents).get(year)?.fingerprint ?? null;
  const effectiveYear = +ruleFor(year).effective.slice(0,4);
  const lawKey = `law/${effectiveYear}`;
  const scheduleReady = () => {
    if (opt.expectation === 'absent') return !discovered.has(`annual/${year}`);
    if (!discovered.has(`annual/${year}`)) return false;
    return opt.expectation !== 'revision' || discovered.has(`extension/${year}`) && !previousEvents.some(e => e.kind === 'extension' && e.year === year);
  };
  const ready = () => scheduleReady() && (opt.expectation === 'absent' || discovered.has(lawKey));
  try {
    async function search(scope, engine) {
      const {documents, trace} = engine === 'direct'
        ? await searchOfficial(year, cutoff, {scope, effectiveYear, revision: opt.expectation === 'revision'})
        : await investigate(year, cutoff, {scope, retry: engine === 'retry', effectiveYear});
      report.traces.push(trace);
      const verified = new Set();
      for (const row of documents) {
        const key = row.slice(0,2).join('/');
        if (verified.has(key)) continue;
        let event;
        try { event = await collect(row); }
        catch (error) {
          report.rejected.push({kind: row[0], url: row[3], error: inspect(error, {depth: 0})});
          if (row[0] === 'correction' || (!['annual','extension'].includes(row[0]) && ![2014,2025].includes(row[1]))) throw error;
          continue;
        }
        const saved = discovered.get(key);
        if (saved && (json(saved.data) !== json(event.data) || saved.published_at !== event.published_at)) throw Error(`Conflicting official inputs for ${key}`);
        discovered.set(key, saved || event);
        verified.add(key);
      }
    }
    await search('schedule', 'model');
    if (!scheduleReady() || opt.expectation === 'absent') await search('schedule', 'direct');
    if (!scheduleReady() && opt.expectation !== 'absent') await search('schedule', 'retry');
    if (opt.expectation !== 'absent' && !discovered.has(lawKey)) {
      await search('law', 'model');
      if (!discovered.has(lawKey)) await search('law', 'direct');
      if (!discovered.has(lawKey)) await search('law', 'retry');
    }
    if (report.rejected.some(item => !item.error.includes('after cutoff') && ![...discovered.values()].some(e => e.kind === item.kind && (e.kind === 'law' || e.year === year)))) throw Error('Unresolved candidate source verification error; see stage report');
    if (!ready()) throw Error(`Discovery result did not satisfy ${opt.expectation} expectation for ${year}; see stage report`);
    if (opt.expectation === 'absent') {
      console.log(`${year} remains unpublished at ${cutoff}`);
    } else {
      const events = await archive([...discovered.values()]);
      if (opt.expectation === 'revision' && state(events).get(year)?.fingerprint === previous) throw Error('Revision did not change the target year');
      await render(events);
      await save(ledgerPath, events);
    }
    report.verified = true;
  } finally {
    await save(reportPath, report);
  }
} else {
  throw Error('Usage: node src/cli.mjs stage|build --year YYYY --as-of YYYY-MM-DD [--expectation present|revision|absent]');
}
