// Local check of the write tools: node --env-file=.env scripts/try-write.js "request" [Speaker]
import { runAgent } from '../src/agent.js';
import { sql } from '../src/db.js';
import { saveFile } from '../src/docs.js';

const out = await runAgent({ task: process.argv[2], speaker: process.argv[3] || 'Sanidhya' });
console.log(out.text);
for (const f of out.files || []) console.log('FILE', saveFile(f, process.env.OUT_DIR || 'out'));
console.log(`(${out.ms} ms, cost ${out.cost})`);
await sql.end();
