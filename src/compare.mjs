// Runs only after Pages published the final rehearsal stage. No baseline is
// provided to the research, generation, or deployment jobs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const owner = 'https://outmost9271.github.io/';
const baseline = `${owner}cn-holiday-calendar/v1/CN/`;
const rehearsal = `${owner}cn-holiday-calendar-rehearsal/v1/CN/`;
async function load(base, file, acceptable = () => true) {
  for (let n = 0; n < 12; n++) {
    const response = await fetch(`${base}${file}?audit=${Date.now()}-${n}`, { signal: AbortSignal.timeout(15000), headers: { 'cache-control': 'no-cache' } });
    if (response.ok) {
      const text = await response.text();
      const json = JSON.parse(text);
      if (acceptable({text, json})) return { text, json };
    } else { await response.body?.cancel(); }
    if (n === 11) throw Error(`Pages did not serve expected ${file}; last HTTP status ${response.status}`);
    await new Promise(resolve => setTimeout(resolve, 7500));
  }
}
const {json: index} = await load(rehearsal, 'index.json', ({json}) => json.years?.length === 8);
assert.deepEqual(index.years.map(item => item.year), Array.from({length: 8}, (_, i) => 2020 + i));
let dates = 0;
for (const {year, files} of index.years) {
  const name = `${year}.days.json`;
  const [actual, expected] = await Promise.all([load(rehearsal,name, ({text}) => createHash('sha256').update(text).digest('hex') === files[name]), load(baseline,name)]);
  assert.equal(createHash('sha256').update(actual.text).digest('hex'), files[name]);
  assert.deepEqual(actual.json.days, expected.json.days, `Differences in year ${year}`);
  dates += Object.keys(actual.json.days).length;
  console.log(`${year}: matches the production baseline on every published date`);
}
console.log(`Verified ${dates} dates across ${index.years.length} years`);
