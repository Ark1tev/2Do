'use strict';
/* =========================================================================
   Servidor de "Cierre": sirve la app y guarda los cierres.
   - Datos en SQLite (node:sqlite, incluido en Node 22.5+). Sin dependencias.
   - Fotos como archivos .jpg en DATA_DIR/fotos/AAAA-MM/.
   - Acceso con el PIN del local (variable CIERRE_PIN).
   ========================================================================= */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';
const PIN = process.env.CIERRE_PIN || '';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const PHOTO_DIR = path.join(DATA_DIR, 'fotos');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const COOKIE_SECURE = process.env.COOKIE_SECURE !== '0';
const TRUST_PROXY = process.env.TRUST_PROXY !== '0';
const SESSION_DAYS = 365;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_OPS = 500;          // cambios por petición; el resto se manda en la siguiente
const MAX_ITEMS = 200;

// Intentos de PIN. Por IP: 8 fallos seguidos bloquean esa IP 15 minutos.
// En total (todas las IPs): LOGIN_GLOBAL_MAX fallos en 24 h bloquean la entrada
// de móviles nuevos hasta que pasen. Frena a quien cambie de IP para probar PINs.
// Los móviles que ya tienen sesión siguen funcionando.
const LOGIN_IP_MAX = 8;
const LOGIN_IP_LOCK_MS = 15 * 60e3;
const LOGIN_GLOBAL_MAX = Number(process.env.LOGIN_GLOBAL_MAX) || 50;
const LOGIN_GLOBAL_WINDOW_MS = 24 * 3600e3;

if (PIN.length < 4) {
  console.error('Falta CIERRE_PIN (mínimo 4 caracteres). Ej: CIERRE_PIN=482193 node server/server.js');
  process.exit(1);
}
if (PIN.length < 6) {
  console.warn('Aviso: el PIN tiene menos de 6 caracteres. Es la única barrera de acceso: usa uno más largo.');
}
// Si cambias el PIN, las sesiones antiguas dejan de valer.
const PIN_TAG = crypto.createHash('sha256').update('cierre:' + PIN).digest('hex').slice(0, 16);

const DEFAULT_ITEMS = [
  ['Horno apagado', true],
  ['Gas cerrado', true],
  ['Freidora y planchas apagadas', false],
  ['Cámaras y neveras cerradas', false],
  ['Basuras sacadas', false],
  ['Motos guardadas', false],
  ['Caja cuadrada y guardada', false],
  ['Luces apagadas', false],
  ['Puertas y persiana cerradas', true],
  ['Alarma activada', false],
];

/* ------------------------------ base de datos ------------------------------ */

fs.mkdirSync(PHOTO_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'cierre.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, pin_tag TEXT, name TEXT, created_at INTEGER, last_seen INTEGER);
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS days (
    date TEXT PRIMARY KEY, items TEXT NOT NULL DEFAULT '[]',
    closed_at INTEGER, closed_by TEXT, note TEXT, updated_at INTEGER);
  CREATE TABLE IF NOT EXISTS checks (
    date TEXT, item_id TEXT, at INTEGER, by TEXT, PRIMARY KEY (date, item_id));
  CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY, date TEXT, item_id TEXT, at INTEGER, by TEXT,
    file TEXT, uploaded_at INTEGER, deleted_at INTEGER, deleted_by TEXT);
  CREATE INDEX IF NOT EXISTS photos_date ON photos(date);
  -- Cierres eliminados del historial: se guarda una copia por si hace falta recuperarlos.
  CREATE TABLE IF NOT EXISTS deleted_days (
    id INTEGER PRIMARY KEY, date TEXT, data TEXT, deleted_at INTEGER, deleted_by TEXT);
`);

const q = {
  kvGet: db.prepare('SELECT value FROM kv WHERE key = ?'),
  kvSet: db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  sessGet: db.prepare('SELECT * FROM sessions WHERE token = ?'),
  sessAdd: db.prepare('INSERT INTO sessions (token, pin_tag, name, created_at, last_seen) VALUES (?, ?, ?, ?, ?)'),
  sessSeen: db.prepare('UPDATE sessions SET last_seen = ? WHERE token = ?'),
  sessDel: db.prepare('DELETE FROM sessions WHERE token = ?'),
  sessPurge: db.prepare('DELETE FROM sessions WHERE last_seen < ? OR pin_tag != ?'),
  dayGet: db.prepare('SELECT * FROM days WHERE date = ?'),
  dayUpsert: db.prepare(`INSERT INTO days (date, items, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at`),
  dayClose: db.prepare('UPDATE days SET closed_at = ?, closed_by = ?, note = ?, items = ?, updated_at = ? WHERE date = ?'),
  dayReopen: db.prepare('UPDATE days SET closed_at = NULL, updated_at = ? WHERE date = ?'),
  daysOpen: db.prepare('SELECT date FROM days WHERE closed_at IS NULL'),
  daysAll: db.prepare('SELECT * FROM days ORDER BY date DESC LIMIT ?'),
  checksOf: db.prepare('SELECT item_id, at, by FROM checks WHERE date = ?'),
  checkSet: db.prepare(`INSERT INTO checks (date, item_id, at, by) VALUES (?, ?, ?, ?)
    ON CONFLICT(date, item_id) DO NOTHING`),
  checkDel: db.prepare('DELETE FROM checks WHERE date = ? AND item_id = ?'),
  photosOf: db.prepare('SELECT id, item_id FROM photos WHERE date = ? AND deleted_at IS NULL ORDER BY at'),
  photoGet: db.prepare('SELECT * FROM photos WHERE id = ?'),
  photoAdd: db.prepare(`INSERT OR IGNORE INTO photos (id, date, item_id, at, by, file, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?)`),
  photoDel: db.prepare('UPDATE photos SET deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL'),
  photosDelDay: db.prepare('UPDATE photos SET deleted_at = ?, deleted_by = ? WHERE date = ? AND deleted_at IS NULL'),
  checksDelDay: db.prepare('DELETE FROM checks WHERE date = ?'),
  dayDel: db.prepare('DELETE FROM days WHERE date = ?'),
  trashAdd: db.prepare('INSERT INTO deleted_days (date, data, deleted_at, deleted_by) VALUES (?, ?, ?, ?)'),
};

function getItems() {
  const row = q.kvGet.get('items');
  if (row) return JSON.parse(row.value);
  const items = DEFAULT_ITEMS.map(([text, needsPhoto]) => ({ id: newId(), text, needsPhoto }));
  q.kvSet.run('items', JSON.stringify(items));
  return items;
}

function newId() { return Date.now().toString(36) + crypto.randomBytes(4).toString('hex'); }

// Lista de tareas de un día abierto: la plantilla actual + las tareas ya
// borradas de la plantilla que ese día tenían marca o fotos.
function mergedItems(date, stored) {
  const tpl = getItems().map(i => ({ id: i.id, text: i.text, needsPhoto: !!i.needsPhoto }));
  const used = new Set([
    ...q.checksOf.all(date).map(c => c.item_id),
    ...q.photosOf.all(date).map(p => p.item_id),
  ]);
  const orphans = stored.filter(i => !tpl.some(t => t.id === i.id) && used.has(i.id));
  return [...tpl, ...orphans];
}

// Crea el día si no existe y refresca su lista de tareas mientras esté abierto.
function touchDay(date) {
  const row = q.dayGet.get(date);
  if (row && row.closed_at) return;
  const stored = row ? JSON.parse(row.items) : [];
  q.dayUpsert.run(date, JSON.stringify(mergedItems(date, stored)), Date.now());
}

function dayState(date) {
  const row = q.dayGet.get(date);
  const stored = row ? JSON.parse(row.items) : [];
  const items = row && row.closed_at ? stored : mergedItems(date, stored);
  const done = {};
  for (const c of q.checksOf.all(date)) done[c.item_id] = { at: c.at, by: c.by || '' };
  const photos = {};
  for (const p of q.photosOf.all(date)) (photos[p.item_id] = photos[p.item_id] || []).push(p.id);
  return {
    date, items, done, photos,
    closedAt: row ? row.closed_at : null,
    closedBy: row ? row.closed_by || '' : '',
    note: row ? row.note || '' : '',
    exists: !!row,
  };
}

/* --------------------------------- validación --------------------------------- */

const RE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RE_ID = /^[a-z0-9]{6,40}$/;
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const num = v => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : Date.now());

function cleanItem(i) {
  if (!i || typeof i !== 'object') throw httpError(400, 'item');
  if (!RE_ID.test(String(i.id))) throw httpError(400, 'item id');
  const text = str(i.text, 120);
  if (!text) throw httpError(400, 'item text');
  return { id: i.id, text, needsPhoto: !!i.needsPhoto };
}

function cleanItems(list) {
  if (!Array.isArray(list)) throw httpError(400, 'items');
  return list.slice(0, MAX_ITEMS).map(cleanItem);
}

const isClosed = date => !!(q.dayGet.get(date) || {}).closed_at;

/* ---------------------------------- operaciones ---------------------------------- */

// Guarda la plantilla y la aplica a los días que siguen abiertos.
function saveTemplate(items) {
  q.kvSet.run('items', JSON.stringify(items));
  for (const d of q.daysOpen.all()) touchDay(d.date);
}

// Los cambios de la plantilla van tarea a tarea (añadir, editar, mover, quitar)
// para que los de varios móviles se sumen en vez de pisarse. Si la tarea ya no
// existe porque otro móvil la quitó, el cambio no hace nada.
function applyItemOp(op) {
  const items = getItems();
  if (op.type === 'itemAdd') {
    const item = cleanItem(op.item);
    if (items.some(i => i.id === item.id)) return;
    if (items.length >= MAX_ITEMS) throw httpError(400, 'Demasiadas tareas');
    items.push(item);
    return saveTemplate(items);
  }
  if (!RE_ID.test(String(op.id))) throw httpError(400, 'id');
  const i = items.findIndex(x => x.id === op.id);
  if (i < 0) return;
  switch (op.type) {
    case 'itemUpdate':
      if (op.text !== undefined) {
        const text = str(op.text, 120);
        if (!text) throw httpError(400, 'item text');
        items[i].text = text;
      }
      if (op.needsPhoto !== undefined) items[i].needsPhoto = !!op.needsPhoto;
      break;
    case 'itemMove': {
      const j = i + (Number(op.dir) < 0 ? -1 : 1);
      if (j < 0 || j >= items.length) return;
      [items[i], items[j]] = [items[j], items[i]];
      break;
    }
    case 'itemRemove':
      items.splice(i, 1);
      break;
  }
  saveTemplate(items);
}

function applyOp(op, sess) {
  if (!op || typeof op !== 'object') throw httpError(400, 'op');
  const by = str(op.by || sess.name, 60);
  const date = op.date;
  if (['check', 'uncheck', 'close', 'reopen', 'deleteDay'].includes(op.type) && !RE_DATE.test(String(date))) throw httpError(400, 'date');

  switch (op.type) {
    // En un día ya cerrado no se cambia lo marcado: hay que reabrirlo antes.
    // Así, un móvil que estaba sin conexión no altera un cierre ya hecho.
    case 'check':
      if (!RE_ID.test(String(op.itemId))) throw httpError(400, 'itemId');
      if (isClosed(date)) break;
      q.checkSet.run(date, op.itemId, num(op.at), by);
      touchDay(date);
      break;
    case 'uncheck':
      if (!RE_ID.test(String(op.itemId))) throw httpError(400, 'itemId');
      if (isClosed(date)) break;
      q.checkDel.run(date, op.itemId);
      touchDay(date);
      break;
    case 'close': {
      touchDay(date);
      const items = op.items ? cleanItems(op.items) : dayState(date).items;
      q.dayClose.run(num(op.at), by, str(op.note, 1000), JSON.stringify(items), Date.now(), date);
      break;
    }
    case 'reopen':
      q.dayReopen.run(Date.now(), date);
      touchDay(date);
      break;
    case 'deletePhoto': {
      // Borrado lógico: la foto deja de verse pero el archivo se conserva como evidencia.
      if (!RE_ID.test(String(op.id))) throw httpError(400, 'id');
      const p = q.photoGet.get(op.id);
      if (p && isClosed(p.date)) break;
      q.photoDel.run(Date.now(), by, op.id);
      if (p) touchDay(p.date);
      break;
    }
    case 'deleteDay': {
      // Quita el cierre del historial (esté abierto o cerrado). Se guarda una
      // copia en deleted_days y las fotos se quedan en disco, como al borrar
      // una foto suelta. Si luego se marca algo ese día, empieza de cero.
      const row = q.dayGet.get(date);
      if (!row) break;
      q.trashAdd.run(date, JSON.stringify(dayState(date)), Date.now(), by);
      q.photosDelDay.run(Date.now(), by, date);
      q.checksDelDay.run(date);
      q.dayDel.run(date);
      break;
    }
    case 'itemAdd':
    case 'itemUpdate':
    case 'itemMove':
    case 'itemRemove':
      applyItemOp(op);
      break;
    case 'items':
      // Lista entera: la mandaban las versiones antiguas de la app. Se sigue
      // aceptando por si queda alguna en la cola de un móvil sin actualizar.
      saveTemplate(cleanItems(op.items));
      break;
    default:
      throw httpError(400, 'op desconocida');
  }
}

/* ----------------------------------- sesiones ----------------------------------- */

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function getSession(req) {
  const token = parseCookies(req).sid;
  if (!token) return null;
  const s = q.sessGet.get(token);
  if (!s || s.pin_tag !== PIN_TAG) return null;
  if (Date.now() - s.last_seen > 3600e3) q.sessSeen.run(Date.now(), token);
  return s;
}

function sessionCookie(token, maxAge) {
  return `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${COOKIE_SECURE ? '; Secure' : ''}`;
}

// El proxy (Caddy, o Traefik en Coolify) añade la IP real al FINAL de
// X-Forwarded-For. Lo que va delante lo manda el cliente y se puede falsear.
function clientIp(req) {
  const xff = TRUST_PROXY && req.headers['x-forwarded-for'];
  if (xff) return xff.split(',').pop().trim();
  return req.socket.remoteAddress;
}

const attempts = new Map(); // ip -> {n, until}
const loginFails = [];      // hora de cada fallo de las últimas 24 h, de cualquier IP

function loginBlocked(ip, now) {
  while (loginFails.length && loginFails[0] < now - LOGIN_GLOBAL_WINDOW_MS) loginFails.shift();
  if (loginFails.length >= LOGIN_GLOBAL_MAX) return true;
  const a = attempts.get(ip);
  return !!a && a.until > now;
}

function loginFailed(ip, now) {
  loginFails.push(now);
  if (loginFails.length === LOGIN_GLOBAL_MAX) {
    console.warn(`${LOGIN_GLOBAL_MAX} PIN incorrectos en 24 h: la entrada de móviles nuevos queda bloqueada hasta que bajen.`);
  }
  const a = attempts.get(ip) || { n: 0, until: 0 };
  a.n += 1;
  if (a.n >= LOGIN_IP_MAX) { a.until = now + LOGIN_IP_LOCK_MS; a.n = 0; }
  attempts.set(ip, a);
  // Que el mapa no crezca sin fin con IPs que no vuelven.
  if (attempts.size > 10000) for (const [k, v] of attempts) if (v.until < now) attempts.delete(k);
}

function pinMatches(pin) {
  const a = crypto.createHash('sha256').update(String(pin)).digest();
  const b = crypto.createHash('sha256').update(PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

/* ------------------------------------- http ------------------------------------- */

function httpError(status, msg) { const e = new Error(msg); e.status = status; return e; }

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(httpError(413, 'Demasiado grande')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw httpError(415, 'JSON');
  try { return JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8') || '{}'); }
  catch (e) { throw e.status ? e : httpError(400, 'JSON no válido'); }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json',
};

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, 'Ruta no válida'); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Prohibido');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'No encontrado');
    const ext = path.extname(file);
    res.writeHead(200, {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      // La app se actualiza siempre (el service worker ya da modo sin conexión).
      'Cache-Control': ext === '.png' ? 'public, max-age=604800' : 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

async function handleApi(req, res, url) {
  const p = url.pathname;

  if (p === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    if (loginBlocked(ip, Date.now())) return send(res, 429, { error: 'Demasiados intentos. Espera unos minutos.' });
    const body = await readJson(req);
    if (!pinMatches(body.pin || '')) {
      loginFailed(ip, Date.now());
      return send(res, 401, { error: 'PIN incorrecto' });
    }
    attempts.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    q.sessAdd.run(token, PIN_TAG, str(body.name, 60), Date.now(), Date.now());
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token, SESSION_DAYS * 86400) });
  }

  const sess = getSession(req);
  if (!sess) return send(res, 401, { error: 'Sin sesión' });

  if (p === '/api/logout' && req.method === 'POST') {
    q.sessDel.run(parseCookies(req).sid);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }

  if (p === '/api/state' && req.method === 'GET') {
    const date = url.searchParams.get('date');
    if (!RE_DATE.test(String(date))) throw httpError(400, 'date');
    return send(res, 200, { items: getItems(), day: dayState(date) });
  }

  if (p === '/api/ops' && req.method === 'POST') {
    const body = await readJson(req);
    const ops = Array.isArray(body.ops) ? body.ops.slice(0, MAX_OPS) : [];
    // Un cambio no válido se descarta solo, sin llevarse al resto del lote.
    // "applied" dice cuántos se han procesado: el móvil reenvía los que sobren.
    const rejected = [];
    db.exec('BEGIN');
    try {
      ops.forEach((op, index) => {
        db.exec('SAVEPOINT op');
        try {
          applyOp(op, sess);
          db.exec('RELEASE op');
        } catch (e) {
          db.exec('ROLLBACK TO op');
          db.exec('RELEASE op');
          if (!e.status) throw e; // fallo del servidor, no del cambio
          rejected.push({ index, error: e.message });
        }
      });
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    if (rejected.length) console.warn('Cambios rechazados', JSON.stringify(rejected));
    return send(res, 200, { ok: true, applied: ops.length, rejected });
  }

  if (p === '/api/days' && req.method === 'GET') {
    const list = q.daysAll.all(400).map(row => {
      const s = dayState(row.date);
      const ids = new Set(s.items.map(i => i.id));
      return {
        date: row.date,
        total: s.items.length,
        done: Object.keys(s.done).filter(id => ids.has(id)).length,
        photos: Object.values(s.photos).reduce((n, a) => n + a.length, 0),
        closedAt: s.closedAt, closedBy: s.closedBy,
      };
    });
    return send(res, 200, { days: list });
  }

  let m = p.match(/^\/api\/days\/(\d{4}-\d{2}-\d{2})$/);
  if (m && req.method === 'GET') return send(res, 200, { day: dayState(m[1]) });

  m = p.match(/^\/api\/photos\/([a-z0-9]{6,40})$/);
  if (m && req.method === 'PUT') {
    const id = m[1];
    const date = url.searchParams.get('date');
    const itemId = url.searchParams.get('item');
    if (!RE_DATE.test(String(date)) || !RE_ID.test(String(itemId))) throw httpError(400, 'parámetros');
    if (req.headers['content-type'] !== 'image/jpeg') throw httpError(415, 'Solo JPEG');
    if (q.photoGet.get(id)) { req.resume(); return send(res, 200, { ok: true, dup: true }); }
    const buf = await readBody(req, MAX_PHOTO_BYTES);
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw httpError(400, 'No es un JPEG');
    const rel = path.join(date.slice(0, 7), `${date}_${id}.jpg`);
    fs.mkdirSync(path.join(PHOTO_DIR, date.slice(0, 7)), { recursive: true });
    const tmp = path.join(PHOTO_DIR, rel + '.tmp');
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, path.join(PHOTO_DIR, rel));
    const at = num(url.searchParams.get('at'));
    const by = str(url.searchParams.get('by') || sess.name, 60);
    db.exec('BEGIN');
    try {
      q.photoAdd.run(id, date, itemId, at, by, rel, Date.now());
      // En un día ya cerrado la foto se guarda como evidencia, pero no marca la tarea.
      if (!isClosed(date)) {
        q.checkSet.run(date, itemId, at, by);
        touchDay(date);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return send(res, 201, { ok: true });
  }

  if (m && (req.method === 'GET' || req.method === 'HEAD')) {
    const photo = q.photoGet.get(m[1]);
    if (!photo) return send(res, 404, 'No encontrada');
    const file = path.join(PHOTO_DIR, photo.file);
    return fs.stat(file, (err, st) => {
      if (err) return send(res, 404, 'No encontrada');
      res.writeHead(200, {
        'Content-Type': 'image/jpeg', 'Content-Length': st.size,
        'Cache-Control': 'private, max-age=31536000, immutable',
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }

  return send(res, 404, { error: 'No existe' });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') {
      db.prepare('SELECT 1').get();
      return send(res, 200, 'ok');
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Método no permitido');
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'Error del servidor' : e.message });
    else res.destroy();
  }
});

/* -------------------------------- copias -------------------------------- */

// Una copia diaria de la base de datos en DATA_DIR/backups (las fotos ya son
// archivos en el mismo volumen). BACKUP_KEEP_DAYS=0 la desactiva.
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP_DAYS = Number(process.env.BACKUP_KEEP_DAYS ?? 30);

function backupDb() {
  if (!BACKUP_KEEP_DAYS) return;
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const name = `cierre-${new Date().toISOString().slice(0, 10)}.db`;
    const file = path.join(BACKUP_DIR, name);
    if (!fs.existsSync(file)) {
      db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      console.log(`Copia de seguridad: ${name}`);
    }
    const limit = Date.now() - BACKUP_KEEP_DAYS * 864e5;
    for (const f of fs.readdirSync(BACKUP_DIR)) {
      const full = path.join(BACKUP_DIR, f);
      if (/^cierre-\d{4}-\d{2}-\d{2}\.db$/.test(f) && fs.statSync(full).mtimeMs < limit) fs.unlinkSync(full);
    }
  } catch (e) {
    console.error('Copia de seguridad fallida', e);
  }
}

q.sessPurge.run(Date.now() - SESSION_DAYS * 86400e3, PIN_TAG);
getItems();
backupDb();
setInterval(backupDb, 3600e3);

// Docker detiene el contenedor con SIGTERM: cerrar limpio para no dejar la base de datos a medias.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close();
    try { db.close(); } catch { /* ya cerrada */ }
    process.exit(0);
  });
}
server.listen(PORT, HOST, () => console.log(`Cierre escuchando en http://${HOST}:${PORT} · datos en ${DATA_DIR}`));
