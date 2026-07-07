// Deck Engine — портал. Plain Node, без зависимостей.
// Лендинг: /   Вход: пароль (PORTAL_PASSWORD, по умолчанию 1111) → cookie.
// Внутри: /portal — просмотр и редактирование всех материалов продукта.
// Правки пишутся на диск и (если задан GITHUB_TOKEN + GITHUB_REPO) коммитятся
// в репозиторий — так они переживают редеплой Render.

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const PORT = process.env.PORT || 4519;
const PASSWORD = process.env.PORTAL_PASSWORD || '1111';
const SECRET = crypto.createHmac('sha256', 'deck-engine-portal').update(PASSWORD).digest('hex');
const AUTH_TOKEN = crypto.createHmac('sha256', SECRET).update('session-v1').digest('hex');

const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GITHUB_REPO || ''; // owner/repo
const GH_BRANCH = process.env.GITHUB_BRANCH || 'main';

// Материалы: локально лежат рядом с сервером; на Render (деплой-репо публичный,
// материалы в приватном) — скачиваются тарболом из приватного репо при старте.
const MATERIALS = fs.existsSync(path.join(ROOT, '00-product'))
  ? ROOT
  : path.join(ROOT, 'data');

function bootstrapMaterials() {
  if (MATERIALS === ROOT) return;
  if (fs.existsSync(path.join(MATERIALS, '00-product'))) return;
  if (!GH_TOKEN || !GH_REPO) {
    console.error('MATERIALS: нет локальных материалов и не задан GITHUB_TOKEN/GITHUB_REPO');
    return;
  }
  console.log(`MATERIALS: скачиваю тарбол ${GH_REPO}@${GH_BRANCH}…`);
  fs.mkdirSync(MATERIALS, { recursive: true });
  const tarPath = path.join(ROOT, 'materials.tar.gz');
  execFileSync('curl', ['-sfL',
    '-H', `Authorization: Bearer ${GH_TOKEN}`,
    '-o', tarPath,
    `https://api.github.com/repos/${GH_REPO}/tarball/${GH_BRANCH}`]);
  execFileSync('tar', ['xzf', tarPath, '--strip-components=1', '-C', MATERIALS]);
  fs.unlinkSync(tarPath);
  console.log('MATERIALS: готово');
}
try { bootstrapMaterials(); } catch (e) { console.error('MATERIALS bootstrap failed:', e.message); }

// Что видно и редактируемо в портале
const ALLOWED_DIRS = ['00-product', '01-onboarding', '02-plugin', '03-teaching', '04-support', 'site'];
const ALLOWED_FILES = ['README.md', 'CONTEXT.md', 'make-client-pack.sh'];
// Что нельзя перезаписать через портал (самосохранение)
const WRITE_BLOCKED = ['server.js', 'package.json', 'portal'];

const TEXT_EXT = new Set(['.md', '.markdown', '.txt', '.json', '.html', '.css', '.js', '.sh', '.ps1', '.template', '.yml', '.yaml', '.svg']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon', '.md': 'text/plain; charset=utf-8',
  '.woff': 'font/woff', '.woff2': 'font/woff2',
};

function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
function sendFile(res, filePath, code = 200) {
  const ext = path.extname(filePath).toLowerCase();
  fs.readFile(filePath, (err, data) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(code, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function isAuthed(req) { return parseCookies(req).de_auth === AUTH_TOKEN; }

function safeResolve(rel) {
  if (!rel || rel.includes('\0')) return null;
  const clean = path.normalize(rel).replace(/^([/\\])+/, '');
  const abs = path.resolve(MATERIALS, clean);
  if (!abs.startsWith(MATERIALS + path.sep) && abs !== MATERIALS) return null;
  const first = clean.split(/[/\\]/)[0];
  if (!ALLOWED_DIRS.includes(first) && !ALLOWED_FILES.includes(clean)) return null;
  return abs;
}
function writeAllowed(rel) {
  const first = path.normalize(rel).split(/[/\\]/)[0];
  return !WRITE_BLOCKED.includes(first);
}

async function buildTree(dirAbs, dirRel) {
  const out = [];
  const entries = await fsp.readdir(dirAbs, { withFileTypes: true });
  entries.sort((a, b) => (a.isDirectory() === b.isDirectory()) ? a.name.localeCompare(b.name) : (a.isDirectory() ? -1 : 1));
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('._') || e.name === 'node_modules' || e.name === 'dist') continue;
    const rel = dirRel ? dirRel + '/' + e.name : e.name;
    if (e.isDirectory()) {
      out.push({ name: e.name, path: rel, type: 'dir', children: await buildTree(path.join(dirAbs, e.name), rel) });
    } else {
      const st = await fsp.stat(path.join(dirAbs, e.name));
      out.push({ name: e.name, path: rel, type: 'file', size: st.size });
    }
  }
  return out;
}

async function githubCommit(rel, content) {
  if (!GH_TOKEN || !GH_REPO) return { synced: false, reason: 'no token/repo configured' };
  const apiBase = `https://api.github.com/repos/${GH_REPO}/contents/${encodeURIComponent(rel).replace(/%2F/g, '/')}`;
  const headers = {
    'Authorization': `Bearer ${GH_TOKEN}`, 'User-Agent': 'deck-engine-portal',
    'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json',
  };
  let sha;
  const getRes = await fetch(`${apiBase}?ref=${GH_BRANCH}`, { headers });
  if (getRes.ok) sha = (await getRes.json()).sha;
  const putRes = await fetch(apiBase, {
    method: 'PUT', headers,
    body: JSON.stringify({
      message: `portal edit: ${rel}`,
      content: Buffer.from(content, 'utf8').toString('base64'),
      branch: GH_BRANCH, ...(sha ? { sha } : {}),
    }),
  });
  if (!putRes.ok) return { synced: false, reason: `github ${putRes.status}` };
  return { synced: true };
}

function readBody(req, cap = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > cap) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;

    // ── публичное ──
    if (p === '/' && req.method === 'GET') return sendFile(res, path.join(ROOT, 'portal', 'landing.html'));
    if (p === '/favicon.svg') return sendFile(res, path.join(ROOT, 'portal', 'favicon.svg'));
    if (p === '/healthz') return send(res, 200, { ok: true });

    if (p === '/api/login' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req) || '{}');
      if (body.password === PASSWORD) {
        return send(res, 200, { ok: true }, {
          'Set-Cookie': `de_auth=${AUTH_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
        });
      }
      return send(res, 401, { ok: false, error: 'Неверный пароль' });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'de_auth=; Path=/; Max-Age=0' });
    }

    // ── дальше — только со входом ──
    if (p === '/portal' || p === '/portal/') {
      if (!isAuthed(req)) { res.writeHead(302, { Location: '/#login' }); return res.end(); }
      return sendFile(res, path.join(ROOT, 'portal', 'app.html'));
    }
    if (!isAuthed(req) && p.startsWith('/api/')) return send(res, 401, { error: 'войдите заново' });

    if (p === '/api/tree' && req.method === 'GET') {
      const tree = [];
      for (const f of ALLOWED_FILES) {
        try { const st = await fsp.stat(path.join(MATERIALS, f)); tree.push({ name: f, path: f, type: 'file', size: st.size }); } catch {}
      }
      for (const d of ALLOWED_DIRS) {
        try { tree.push({ name: d, path: d, type: 'dir', children: await buildTree(path.join(MATERIALS, d), d) }); } catch {}
      }
      return send(res, 200, { tree });
    }

    if (p === '/api/file' && req.method === 'GET') {
      const rel = u.searchParams.get('path') || '';
      const abs = safeResolve(rel);
      if (!abs) return send(res, 400, { error: 'недопустимый путь' });
      const ext = path.extname(abs).toLowerCase();
      const st = await fsp.stat(abs).catch(() => null);
      if (!st || !st.isFile()) return send(res, 404, { error: 'файл не найден' });
      if (st.size > 2 * 1024 * 1024) return send(res, 413, { error: 'файл слишком большой' });
      if (!TEXT_EXT.has(ext) && ext !== '') return send(res, 415, { error: 'бинарный файл — не показываю' });
      const content = await fsp.readFile(abs, 'utf8');
      return send(res, 200, { path: rel, content, editable: writeAllowed(rel) });
    }

    if (p === '/api/file' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req) || '{}');
      const rel = body.path || '';
      const abs = safeResolve(rel);
      if (!abs) return send(res, 400, { error: 'недопустимый путь' });
      if (!writeAllowed(rel)) return send(res, 403, { error: 'этот файл нельзя редактировать из портала' });
      if (typeof body.content !== 'string') return send(res, 400, { error: 'нет содержимого' });
      await fsp.writeFile(abs, body.content, 'utf8');
      let gh = { synced: false, reason: 'skipped' };
      try { gh = await githubCommit(rel.replace(/\\/g, '/'), body.content); } catch (e) { gh = { synced: false, reason: String(e.message || e) }; }
      return send(res, 200, { ok: true, github: gh });
    }

    // превью HTML-файлов материалов (шаблон дека и т.п.) в iframe
    if (p.startsWith('/raw/') && req.method === 'GET') {
      const rel = decodeURIComponent(p.slice(5));
      const abs = safeResolve(rel);
      if (!abs) return send(res, 400, { error: 'недопустимый путь' });
      return sendFile(res, abs);
    }

    // статика портала
    if (p.startsWith('/portal/')) {
      const rel = path.normalize(p.slice('/portal/'.length));
      if (rel.includes('..')) return send(res, 400, { error: 'bad path' });
      return sendFile(res, path.join(ROOT, 'portal', rel));
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: String(e.message || e) });
  }
});

server.listen(PORT, () => console.log(`deck-engine portal on :${PORT}`));
