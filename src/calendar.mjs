import { readFileSync } from 'node:fs';
import lunar from 'lunar-javascript';
import Ajv2020 from 'ajv/dist/2020.js';
import { sha } from './sources.mjs';

const { Lunar, Solar } = lunar;
const rules = JSON.parse(readFileSync(new URL('../data/rules.json', import.meta.url)));
const schema = JSON.parse(readFileSync(new URL('../schemas/calendar.schema.json', import.meta.url)));
const ajv = new Ajv2020({ allErrors: true });
ajv.addFormat('date', value => { try { return validDate(value); } catch { return false; } });
ajv.addFormat('date-time', value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)));
const validateSchema = ajv.compile(schema);
const dayMs = 86400000;
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const json = value => JSON.stringify(value, null, 2) + '\n';
export function iso(y, m, d) {
  const value = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const date = new Date(value + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value) throw Error(`Invalid date: ${value}`);
  return value;
}
export const shift = (date, days) => new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
export const validDate = date => typeof date === 'string' && iso(...date.split('-').map(Number)) === date;
const keys = Object.keys(rules.holidays);
const minute = line => line.replace(/\([^()]*\)/g, '');
const unique = values => [...new Set(values)];
const datePattern = '(?:(\\d{4})年)?(?:(\\d{1,2})月)?(\\d{1,2})日';
const restPattern = new RegExp(`^${datePattern}(?:至${datePattern})?放假(?:调休)?(?:(?:,共)?(\\d+)天)?(?:,(?:与周末连休|不调休))?$`);
const workPattern = new RegExp(`^(?:${datePattern})(?:[、,](?:${datePattern}))*上班$`);
const block = /^[一二三四五六七八九十]+、([^:：]+)[:：](.*)$/;

export function parseAnnual(text, year) {
  const results = new Map();
  for (const line of text.split('\n')) {
    const m = line.match(block);
    if (!m || !/放假/.test(m[2])) continue;
    const names = m[1].replace(/节放假安排$/, '节').split(/[、,和与]/);
    if (names.some(name => !keys.includes(name))) throw Error(`Unsupported holiday: ${m[1]}`);
    const clean = minute(m[2]);
    const sentences = clean.split(/[。；;]/).filter(Boolean);
    const rest = sentences[0]?.match(restPattern);
    if (!rest || !rest[2]) throw Error(`Unrecognized rest schedule: ${line}`);
    const [, y1, m1, d1, y2, m2, d2, count] = rest;
    const crossover = +m1 === 12 && +m2 === 1;
    const startYear = Number(y1 || (crossover && names.includes('元旦') ? year - 1 : year));
    const endYear = Number(y2 || (crossover ? startYear + 1 : startYear));
    const start = iso(startYear, +m1, +d1);
    const end = d2 ? iso(endYear, +(m2 || m1), +d2) : start;
    if (end < start || (Date.parse(end) - Date.parse(start)) / dayMs > 31 || (count && shift(start, +count - 1) !== end)) throw Error(`Invalid range: ${line}`);
    const work = [];
    for (const sentence of sentences.slice(1)) {
      if (sentence.startsWith('鼓励各单位结合带薪年休假') && year === 2024) continue;
      if (!workPattern.test(sentence)) throw Error(`Unrecognized schedule statement: ${line}`);
      for (const [, y, mth, d] of sentence.matchAll(new RegExp(datePattern, 'g'))) {
        if (!mth) throw Error(`Missing month in work date: ${line}`);
        const workYear = y || (crossover && names.includes('元旦') && +mth === 12 ? startYear : year);
        work.push(iso(+workYear, +mth, +d));
      }
    }
    for (const name of names) {
      const [id, label] = rules.holidays[name];
      const value = { id, name: label, rest_ranges: [[start, end]], work_dates: unique(work).sort() };
      if (results.has(name) && JSON.stringify(results.get(name)) !== JSON.stringify(value)) throw Error(`Inconsistent duplicate holiday: ${name}`);
      results.set(name, value);
    }
  }
  if (results.size !== keys.length) throw Error(`Incomplete schedule for ${year}; found ${[...results.keys()]}`);
  return [...results.values()].sort((a, b) => order(a.id, b.id));
}

export function parseExtension(text, year) {
  const matches = unique(text.split('\n').map(minute).filter(line => /^一、延长\d{4}年春节假期至/.test(line)));
  const match = matches[0]?.match(/^一、延长(\d{4})年春节假期至(\d+)月(\d+)日,(\d+)月(\d+)日起正常上班。$/);
  if (matches.length !== 1 || !match || +match[1] !== year) throw Error(`Unsupported extension for ${year}`);
  const end = iso(year, +match[2], +match[3]);
  if (shift(end, 1) !== iso(year, +match[4], +match[5])) throw Error('Extension finish date disagrees with return to work');
  return { id: 'spring_festival', end };
}

export function ruleFor(year) {
  const id = `${year}-01-01`;
  const rule = rules.versions.findLast(version => version.effective <= id);
  if (!rule) throw Error(`No verified legal rule for ${year}`);
  return rule;
}

export function verifyLaw(text, year) {
  const rule = ruleFor(year);
  if (!text.includes(`${year}年1月1日起施行`) || !rule.documents.filter(s => !/^\d{4}-/.test(s)).every(s => text.includes(s))) throw Error(`Legal rule does not match document for ${year}`);
}

export function statutory(year) {
  const rule = ruleFor(year);
  return Object.fromEntries(Object.entries(rules.holidays).map(([cn, [id, , system, m, d, offsets]]) => {
    const base = system === 'solar' ? iso(year, m, d) : system === 'lunar' ? Lunar.fromYmd(year, m, d).getSolar().toYmd()
      : Solar.fromYmd(year, 4, 5).getLunar().getJieQiTable()['清明'].toYmd();
    return [id, (rule.changes[cn] || offsets).map(offset => shift(base, offset))];
  }));
}

export function expand(calendar) {
  if (!validateSchema(calendar)) throw Error(`Invalid calendar: ${ajv.errorsText(validateSchema.errors)}`);
  if (new Set(calendar.holidays.map(h => h.id)).size !== calendar.holidays.length) throw Error('Duplicate holiday identifier');
  const prefix = `${calendar.year}-`;
  for (const h of calendar.holidays) {
    if ([...h.statutory_dates, ...h.work_dates, ...h.rest_ranges.flat()].some(date => !date.startsWith(prefix)) ||
      h.rest_ranges.some(([start, end]) => start > end)) throw Error(`Invalid bounds for ${h.id}`);
  }
  const result = {};
  for (let date = iso(calendar.year, 1, 1); date.startsWith(`${calendar.year}-`); date = shift(date, 1)) {
    const weekday = new Date(date + 'T00:00:00Z').getUTCDay() || 7;
    const defaults = calendar.default_rest_weekdays.includes(weekday);
    const statutes = calendar.holidays.filter(h => h.statutory_dates.includes(date));
    const rest = calendar.holidays.filter(h => h.rest_ranges.some(([start, end]) => start <= date && date <= end));
    const work = calendar.holidays.filter(h => h.work_dates.includes(date));
    if (rest.length && work.length) throw Error(`Rest/work conflict: ${date}`);
    const isWorkday = work.length > 0 || (!rest.length && !defaults);
    if (isWorkday && statutes.length) throw Error(`Statutory date marked working: ${date}`);
    result[date] = { is_workday: isWorkday, is_default_rest_day: defaults, is_statutory_holiday: statutes.length > 0,
      reason: work.length ? 'adjusted_workday' : rest.length ? 'holiday_schedule' : defaults ? 'default_rest_day' : 'default_workday',
      holiday_ids: unique([...rest, ...work, ...statutes].map(h => h.id)).sort(), statutory_holiday_ids: statutes.map(h => h.id).sort() };
  }
  return { schema_version: 1, year: calendar.year, region: 'CN', revision: calendar.revision, days: result };
}

export function state(events) {
  const annual = new Map();
  const legal = new Map();
  for (const event of events) {
    if (event.kind === 'law') { legal.set(event.year, event); continue; }
    if (event.kind === 'annual') { annual.set(event.year, { holidays: structuredClone(event.data), sources: [event] }); continue; }
    const item = annual.get(event.year);
    const holiday = item?.holidays.find(h => h.id === event.data.id);
    if (!holiday || holiday.rest_ranges.length !== 1 || event.data.end <= holiday.rest_ranges[0][1]) throw Error('Extension lacks matching initial schedule');
    const previousEnd = holiday.rest_ranges[0][1];
    holiday.rest_ranges[0][1] = event.data.end;
    holiday.work_dates = holiday.work_dates.filter(date => date <= previousEnd || date > event.data.end);
    item.sources.push(event);
  }
  const editions = new Map();
  for (const [year] of annual) {
    const effective = ruleFor(year).effective;
    const law = legal.get(+effective.slice(0, 4));
    if (!law) throw Error(`Missing legal source for ${year}`);
    const byId = new Map();
    const sources = [law];
    for (const [, item] of annual) {
      let applicable = false;
      for (const {id, name, rest_ranges, work_dates} of item.holidays) {
        const ranges = rest_ranges.map(([a,b]) => [a < iso(year, 1, 1) ? iso(year, 1, 1) : a, b > iso(year, 12, 31) ? iso(year, 12, 31) : b]).filter(([a,b]) => a <= b);
        const work = work_dates.filter(date => date.startsWith(`${year}-`));
        if (!ranges.length && !work.length) continue;
        applicable = true;
        const h = byId.get(id) || {id, name, statutory_dates: [], rest_ranges: [], work_dates: []};
        h.rest_ranges.push(...ranges);
        h.work_dates.push(...work);
        byId.set(id, h);
      }
      if (applicable) sources.push(...item.sources);
    }
    for (const [id, dates] of Object.entries(statutory(year))) {
      if (!byId.has(id)) throw Error(`No official schedule for statutory holiday: ${id}`);
      byId.get(id).statutory_dates = dates;
    }
    const holidays = [...byId.values()].sort((a,b) => order(a.id,b.id));
    for (const h of holidays) {
      h.rest_ranges = unique(h.rest_ranges.map(range => range.join('/'))).sort().map(value => value.split('/'));
      h.work_dates = unique(h.work_dates).sort();
    }
    const versionless = { schema_version: 1, year, region: 'CN', scope: 'all_citizens', timezone: 'Asia/Shanghai', default_rest_weekdays: [6, 7], holidays };
    editions.set(year, { versionless, sources, fingerprint: sha(json([versionless, sources.map(source => source.id)])) });
  }
  return editions;
}
