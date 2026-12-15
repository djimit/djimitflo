// Run from the repository root with: npx tsx scripts/research/pr-claim-replay.ts <frozen.json>
import { readFileSync } from 'node:fs';
import { prClaimEvidence, prEvidenceTime } from '../../packages/server/src/services/merge-survival';

const [path, ...extra] = process.argv.slice(2);
if (!path || extra.length) throw new Error('Expected one frozen evidence JSON file');
const packet = JSON.parse(readFileSync(path, 'utf8'));
const cutoff = prEvidenceTime(packet.as_of);
if (typeof packet.as_of !== 'string' || !Number.isFinite(cutoff) || !Array.isArray(packet.cases)) {
  throw new Error('Expected as_of and cases');
}
const keys = new Set<string>();
const results = packet.cases.map((row: { key: string; claim: string; view: unknown }) => {
  if (typeof row.key !== 'string' || !row.key || keys.has(row.key)) throw new Error('Missing or duplicate case key');
  keys.add(row.key);
  if (row.claim !== 'merger' && row.claim !== 'retention') throw new Error('Unsupported claim');
  if (row.view !== null && (typeof row.view !== 'object' || Array.isArray(row.view))) throw new Error('Invalid evidence record');
  return { key: row.key, ...prClaimEvidence(row.claim, row.view, cutoff) };
});
console.log(JSON.stringify({ as_of: packet.as_of, results }, null, 2));
