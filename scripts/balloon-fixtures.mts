// Records the WSPR.live rows behind the real-data balloon tests (src/balloon.real.test.ts).
// Usage: npx tsx scripts/balloon-fixtures.mts          (about 20 queries, one every 2 s)
// Each fixture holds the exact SQL and rows, so the test fails when the query shape changes and the fixtures must be recorded again.
import { gzipSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { trackBalloon, type BalloonParams } from '../src/balloon';
import { CASES } from '../src/balloon.cases';

const dir = new URL('../src/__fixtures__/balloon/', import.meta.url);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const c of CASES) {
  const rec: { sql: string; data: unknown[][] }[] = [];
  const p: BalloonParams = c.params;
  await trackBalloon(p, async (sql) => {
    await sleep(2000);
    const res = await fetch(`https://db1.wspr.live/?query=${encodeURIComponent(`${sql} FORMAT JSONCompact`)}`);
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const j = (await res.json()) as { data: unknown[][] };
    rec.push({ sql, data: j.data });
    return j;
  });
  writeFileSync(new URL(`${c.name}.json.gz`, dir), gzipSync(JSON.stringify(rec)));
  console.log(c.name, rec.map((r) => r.data.length).join(' + '), 'rows');
}
