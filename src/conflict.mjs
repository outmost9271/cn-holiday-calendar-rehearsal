// Post-publication negative test: introduce a valid but contradictory second
// witness, with a recomputed evidence hash, in the disposable runner checkout.
import { readFile, writeFile } from 'node:fs/promises';
import { parseAnnual } from './calendar.mjs';
import { sha } from './sources.mjs';
const ledger = 'data/events.json';
const events = JSON.parse(await readFile(ledger, 'utf8'));
const event = events.find(item => item.kind === 'annual');
const witness = event.sources.find(item => item.role === 'corroboration');
const path = `data/evidence/${witness.evidence_sha256}.txt`;
const text = await readFile(path, 'utf8');
const changed = text.replace(/^(一、元旦:)\S.*$/gm, (_, prefix) => `${prefix}2月2日放假,共1天。`);
if (changed === text || JSON.stringify(parseAnnual(changed, event.year)) === JSON.stringify(event.data)) throw Error('No contradictory dates generated');
witness.evidence_sha256 = sha(changed);
await writeFile(`data/evidence/${witness.evidence_sha256}.txt`, changed);
await writeFile(ledger, JSON.stringify(events));
