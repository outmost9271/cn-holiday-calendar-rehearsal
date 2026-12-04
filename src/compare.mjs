// Runs only after Pages published the final rehearsal stage. No baseline is
// provided to the research, generation, or deployment jobs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const owner = 'https://outmost9271.github.io/';
const baseline = `${owner}cn-holiday-calendar/v1/CN/`;
const rehearsal = `${owner}cn-holiday-calendar-rehearsal/v1/CN/`;
async function load(base, file) {
  for (let n = 0; n < 3; n++) {
    const response = await fetch(base + file, { signal: AbortSignal.timeout(15000) });
    if (response.ok) {
      const text = await response.text();
      return { text, json: JSON.parse(text) };
    }
    if (n === 2) throw Error(`Pages returned ${response.status} for ${file}`);
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}
const {json: index} = await load(rehearsal, 'index.json');
assert.deepEqual(index.years.map(item => item.year), Array.from({length: 8}, (_, i) => 2020 + i));
let dates = 0;
for (const {year, files} of index.years) {
  const name = `${year}.days.json`;
  const [actual, expected] = await Promise.all([load(rehearsal,name), load(baseline,name)]);
  assert.equal(createHash('sha256').update(actual.text).digest('hex'), files[name]);
  assert.deepEqual(actual.json.days, expected.json.days, `Differences in year ${year}`);
  dates += Object.keys(actual.json.days).length;
  console.log(`${year}: matches the production baseline on every published date`);
}
console.log(`Verified ${dates} dates across ${index.years.length} years`);
