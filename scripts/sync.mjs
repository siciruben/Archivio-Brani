// Controllo automatico delle novità su Google Drive (eseguito da GitHub Actions).
// Apre l'app stessa in un browser invisibile, così usa ESATTAMENTE le stesse regole di
// conversione e pulizia dell'editor, poi aggiorna archivio.json.
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARCHIVE = path.join(ROOT_DIR, 'archivio.json');
const BRANCH = process.env.GITHUB_REF_NAME || 'main';
const DEFAULT_FOLDER = '1IPt2KjhIlYi-NSurp5OLINNR5n45kUhO';

/* ---------- accesso a Google con l'account di servizio ---------- */
const b64u = (x) => Buffer.from(x).toString('base64url');
export function makeJwt(sa, now = Math.floor(Date.now() / 1000)) {
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64u(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/drive.readonly',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }));
  const sig = crypto.createSign('RSA-SHA256').update(head + '.' + claim).sign(sa.private_key, 'base64url');
  return head + '.' + claim + '.' + sig;
}
async function accessToken(sa) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: makeJwt(sa) }),
  });
  if (!r.ok) throw new Error('Accesso a Google non riuscito (' + r.status + '): ' + (await r.text()));
  return (await r.json()).access_token;
}

/* ---------- unione con l'archivio più recente su GitHub ----------
   Se nel frattempo l'amministratore ha pubblicato modifiche, le sue vincono:
   il controllo aggiunge/aggiorna solo i brani che ha toccato lui. */
export function mergeLatest(baseSongs, afterSongs, latestSongs) {
  const j = (x) => JSON.stringify(x);
  const base = new Map(baseSongs.map((s) => [s.id, s]));
  const touched = afterSongs.filter((s) => !base.has(s.id) || j(s) !== j(base.get(s.id)));
  if (!latestSongs) return { songs: afterSongs, conflicts: 0 };
  const out = new Map(latestSongs.map((s) => [s.id, s]));
  let conflicts = 0;
  for (const s of touched) {
    const cur = out.get(s.id);
    if (cur && base.has(s.id) && j(cur) !== j(base.get(s.id))) { conflicts++; continue; }
    out.set(s.id, s);
  }
  return { songs: [...out.values()], conflicts };
}

/* ---------- piccolo server locale per aprire la pagina ---------- */
export function serve(dir) {
  const types = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript' };
  const server = http.createServer((req, res) => {
    const u = decodeURIComponent((req.url || '/').split('?')[0]);
    const f = path.join(dir, u === '/' ? 'index.html' : u);
    if (!f.startsWith(dir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

function latestFromGit() {
  try {
    execSync(`git fetch origin ${BRANCH}`, { stdio: 'ignore', cwd: ROOT_DIR });
    return JSON.parse(execSync(`git show origin/${BRANCH}:archivio.json`, { cwd: ROOT_DIR, maxBuffer: 1 << 29 }).toString());
  } catch { return null; }
}
function summary(md) {
  console.log(md.replace(/\*\*/g, ''));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
}

async function main() {
  const sa = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || 'null');
  if (!sa || !sa.private_key) throw new Error('Manca il segreto GOOGLE_SERVICE_ACCOUNT_JSON');
  const folder = process.env.DRIVE_FOLDER_ID || DEFAULT_FOLDER;
  const base = fs.existsSync(ARCHIVE) ? JSON.parse(fs.readFileSync(ARCHIVE, 'utf8')) : { v: 2, songs: [] };

  const token = await accessToken(sa);
  const { chromium } = await import('playwright');
  const server = await serve(ROOT_DIR);
  const browser = await chromium.launch();
  let out;
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.error('Errore nella pagina:', e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html?admin`);
    await page.waitForFunction(() => typeof headlessSync === 'function', null, { timeout: 60000 });
    out = await page.evaluate((a) => headlessSync(a), { token, root: folder, songs: base.songs });
  } finally { await browser.close(); server.close(); }

  const r = out.rep;
  let md = `### Controllo Drive\n- Brani trovati su Drive: **${r.total}**\n- Nuovi (da controllare): **${r.added}**\n- Aggiornati (ancora da controllare): **${r.updated}**\n- Cambiati su Drive (già approvati): **${r.changed}**\n- Non più su Drive: **${r.missing}**\n- Invariati: **${r.skipped}**\n- Errori: **${r.failed}**\n`;
  if (r.errors && r.errors.length) md += '\n' + r.errors.map((e) => '- ' + e).join('\n') + '\n';
  if (!r.total) {
    summary(md + '\n**Nessun documento trovato.** Controlla che le cartelle siano condivise con l\'indirizzo dell\'account di servizio.');
    process.exitCode = 1; return;
  }
  if (r.added + r.updated + r.changed + r.missing === 0) { summary(md + '\nNessuna novità: archivio invariato.'); return; }

  const latest = latestFromGit();
  const { songs, conflicts } = mergeLatest(base.songs, out.songs, latest && latest.songs);
  const meta = latest || base;
  fs.writeFileSync(ARCHIVE, JSON.stringify({ ...meta, v: 2, exported: new Date().toISOString(), songs }));
  summary(md + `\nArchivio aggiornato (${songs.length} brani).` + (conflicts ? ` ${conflicts} brani modificati nel frattempo dall'amministratore sono stati lasciati com'erano.` : ''));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
