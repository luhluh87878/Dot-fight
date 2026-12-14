import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SHARED_DIR = path.join(ROOT, 'shared');
const DIST_DIR = path.join(ROOT, 'dist');

fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(DIST_DIR, { recursive: true });
fs.cpSync(PUBLIC_DIR, DIST_DIR, { recursive: true });
fs.cpSync(SHARED_DIR, path.join(DIST_DIR, 'shared'), { recursive: true });

// Rewrite root-absolute asset paths to relative paths so static subpaths (e.g. GitHub Pages) work
const htmlPath = path.join(DIST_DIR, 'index.html');
let html = fs.readFileSync(htmlPath, 'utf8');
html = html.replace('href="/index.css"', 'href="./index.css"').replace('src="/client.js"', 'src="./client.js"');
fs.writeFileSync(htmlPath, html, 'utf8');

const clientPath = path.join(DIST_DIR, 'client.js');
let clientJs = fs.readFileSync(clientPath, 'utf8');
clientJs = clientJs.replaceAll("from '/shared/", "from './shared/");
fs.writeFileSync(clientPath, clientJs, 'utf8');

for (const name of ['rules.js', 'stats-ui.js']) {
  const jsPath = path.join(DIST_DIR, name);
  const rewritten = fs.readFileSync(jsPath, 'utf8').replaceAll("from '/shared/", "from './shared/");
  fs.writeFileSync(jsPath, rewritten, 'utf8');
}

console.log(`Static frontend bundle generated at ${DIST_DIR}`);
