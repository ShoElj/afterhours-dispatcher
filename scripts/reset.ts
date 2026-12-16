/**
 * Wipe local dispatch data (jobs, calls, transcripts) and re-seed on next boot.
 * Stop the server first — SQLite holds the file open.
 *   npm run reset
 */
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';

const target = resolve(process.env.DB_PATH ?? 'data');
rmSync(target, { recursive: true, force: true });
console.log(`cleared ${target}`);
