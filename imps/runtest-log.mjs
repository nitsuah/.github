import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export const LOG_DIR = '.imp';
/** Writes the runtest output to <wt>/.imp/runtest.log and keeps .imp/ out of git via the repo's info/exclude. */
export function writeRuntestLog(wt, text, { commonDir }) {
    mkdirSync(join(wt, LOG_DIR), { recursive: true });
    writeFileSync(join(wt, LOG_DIR, 'runtest.log'), String(text));
    if (!commonDir) return;
    const ex = join(commonDir, 'info', 'exclude');
    mkdirSync(join(commonDir, 'info'), { recursive: true });
    const cur = existsSync(ex) ? readFileSync(ex, 'utf8') : '';
    if (!cur.split(/\r?\n/).includes(`/${LOG_DIR}/`)) appendFileSync(ex, `${cur && !cur.endsWith('\n') ? '\n' : ''}/${LOG_DIR}/\n`);
}