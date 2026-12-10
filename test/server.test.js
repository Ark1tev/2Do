'use strict';
// Tests de integración: arrancan el servidor de verdad en una carpeta temporal
// y le hablan por HTTP como lo haría la app.  Ejecutar: node --test
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', 'server', 'server.js');
const PIN = '482193';
const DATE = '2026-03-14';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

function freePort() {
  return new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function startServer(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cierre-test-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], {
    env: {
      ...process.env, CIERRE_PIN: PIN, PORT: String(port), HOST: '127.0.0.1',
      DATA_DIR: dir, COOKIE_SECURE: '0', BACKUP_KEEP_DAYS: '0', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stderr.on('data', d => { log += d; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { log += d; if (log.includes('escuchando')) resolve(); });
    child.on('exit', code => reject(new Error(`El servidor salió (${code}):\n${log}`)));
  });
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    async stop() {
      child.kill();
      await once(child, 'exit');
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

// Un "móvil": guarda su cookie de sesión.
function phone(base) {
  let cookie = '';
  async function req(method, p, { json, body, headers = {} } = {}) {
    const h = { ...headers };
    if (cookie) h.cookie = cookie;
    if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
    const res = await fetch(base + p, { method, headers: h, body });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data };
  }
  return {
    req,
    login: (pin = PIN, headers) => req('POST', '/api/login', { json: { pin, name: 'Ana' }, headers }),
    ops: ops => req('POST', '/api/ops', { json: { ops } }),
    state: (date = DATE) => req('GET', `/api/state?date=${date}`),
    putPhoto: (id, itemId, body = JPEG, type = 'image/jpeg') =>
      req('PUT', `/api/photos/${id}?date=${DATE}&item=${itemId}&at=1&by=Ana`, { body, headers: { 'content-type': type } }),
  };
}

// Petición HTTP sin normalizar la ruta (fetch quita los "..").
function rawGet(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, res => { res.resume(); resolve(res.status ?? res.statusCode); })
      .on('error', reject);
  });
}

describe('servidor', () => {
  let srv, a, b, items;

  before(async () => {
    srv = await startServer();
    a = phone(srv.base);
    b = phone(srv.base);
    assert.equal((await a.login()).status, 200);
    assert.equal((await b.login()).status, 200);
    items = (await a.state()).data.items;
  });
  after(() => srv.stop());

  test('sin sesión no hay datos y el PIN incorrecto no entra', async () => {
    const c = phone(srv.base);
    assert.equal((await c.state()).status, 401);
    assert.equal((await c.login('000000')).status, 401);
    assert.equal((await c.state()).status, 401);
    assert.equal(items.length, 10);
  });

  test('un cambio no válido no se lleva por delante al resto del lote', async () => {
    const r = await a.ops([
      { type: 'check', date: DATE, itemId: items[0].id, at: 1 },
      { type: 'nope' },
      null,
      { type: 'check', date: 'ayer', itemId: items[1].id },
      { type: 'check', date: DATE, itemId: items[2].id, at: 2 },
    ]);
    assert.equal(r.status, 200);
    assert.equal(r.data.applied, 5);
    assert.deepEqual(r.data.rejected.map(x => x.index), [1, 2, 3]);
    const { done } = (await a.state()).data.day;
    assert.ok(done[items[0].id]);
    assert.ok(done[items[2].id]);
    assert.equal(done[items[1].id], undefined);
    await a.ops([
      { type: 'uncheck', date: DATE, itemId: items[0].id },
      { type: 'uncheck', date: DATE, itemId: items[2].id },
    ]);
  });

  test('dice cuántos cambios ha procesado si el lote es demasiado largo', async () => {
    const ops = Array.from({ length: 600 }, () => ({ type: 'uncheck', date: DATE, itemId: items[0].id }));
    const r = await a.ops(ops);
    assert.equal(r.status, 200);
    assert.equal(r.data.applied, 500);
  });

  test('los cambios de plantilla de dos móviles se suman', async () => {
    // Los dos parten de la misma lista; cada uno cambia una cosa distinta.
    await a.ops([{ type: 'itemUpdate', id: items[0].id, text: 'Horno y extractor apagados' }]);
    await b.ops([{ type: 'itemAdd', item: { id: 'nuevatarea1', text: 'Toldo recogido', needsPhoto: true } }]);
    await a.ops([{ type: 'itemMove', id: items[2].id, dir: -1 }]);
    await b.ops([{ type: 'itemRemove', id: items[9].id }]);
    // Cambio sobre una tarea que otro móvil ya quitó: no hace nada.
    const r = await a.ops([{ type: 'itemUpdate', id: items[9].id, needsPhoto: true }]);
    assert.deepEqual(r.data.rejected, []);

    const now = (await b.state()).data.items;
    assert.equal(now.length, 10);
    assert.equal(now[0].text, 'Horno y extractor apagados');
    assert.deepEqual(now.slice(1, 3).map(i => i.id), [items[2].id, items[1].id]);
    assert.ok(!now.some(i => i.id === items[9].id));
    assert.deepEqual(now.at(-1), { id: 'nuevatarea1', text: 'Toldo recogido', needsPhoto: true });

    // Añadir dos veces la misma tarea (reintento) no la duplica.
    await b.ops([{ type: 'itemAdd', item: { id: 'nuevatarea1', text: 'Toldo recogido' } }]);
    assert.equal((await b.state()).data.items.length, 10);
    // Un texto vacío se rechaza.
    const bad = await a.ops([{ type: 'itemUpdate', id: items[0].id, text: '   ' }]);
    assert.equal(bad.data.rejected.length, 1);
    items = now;
  });

  test('la lista entera (versión antigua de la app) se sigue aceptando', async () => {
    const r = await a.ops([{ type: 'items', items }]);
    assert.deepEqual(r.data.rejected, []);
    assert.deepEqual((await a.state()).data.items, items);
  });

  test('fotos: se suben una vez, marcan la tarea y solo se aceptan JPEG', async () => {
    const r = await a.putPhoto('foto000001', items[1].id);
    assert.equal(r.status, 201);
    assert.equal((await a.putPhoto('foto000001', items[1].id)).data.dup, true);
    assert.equal((await a.putPhoto('foto000002', items[1].id, Buffer.from('hola'), 'image/png')).status, 415);
    assert.equal((await a.putPhoto('foto000003', items[1].id, Buffer.from('hola mundo'))).status, 400);

    const { day } = (await a.state()).data;
    assert.deepEqual(day.photos[items[1].id], ['foto000001']);
    assert.ok(day.done[items[1].id]);
    const img = await b.req('GET', '/api/photos/foto000001');
    assert.equal(img.status, 200);
    assert.deepEqual(img.data, JPEG);
  });

  test('un día cerrado no cambia hasta que se reabre', async () => {
    await a.ops([{ type: 'check', date: DATE, itemId: items[0].id, at: 5 }]);
    await a.ops([{ type: 'close', date: DATE, at: 10, note: 'ok' }]);

    // Lo que manda después otro móvil (p. ej. al recuperar la conexión) se ignora.
    const r = await b.ops([
      { type: 'check', date: DATE, itemId: items[3].id },
      { type: 'uncheck', date: DATE, itemId: items[0].id },
      { type: 'deletePhoto', id: 'foto000001' },
    ]);
    assert.deepEqual(r.data.rejected, []);
    // Una foto nueva se guarda como evidencia, pero no marca la tarea.
    assert.equal((await b.putPhoto('foto000004', items[4].id)).status, 201);

    let { day } = (await a.state()).data;
    assert.equal(day.closedAt, 10);
    assert.ok(day.done[items[0].id]);
    assert.equal(day.done[items[3].id], undefined);
    assert.equal(day.done[items[4].id], undefined);
    assert.deepEqual(day.photos[items[1].id], ['foto000001']);
    assert.deepEqual(day.photos[items[4].id], ['foto000004']);

    await a.ops([{ type: 'reopen', date: DATE }, { type: 'check', date: DATE, itemId: items[3].id }]);
    ({ day } = (await a.state()).data);
    assert.equal(day.closedAt, null);
    assert.ok(day.done[items[3].id]);
  });

  test('eliminar un cierre lo quita del historial y el día empieza de cero', async () => {
    const before = (await a.req('GET', '/api/days')).data.days;
    assert.ok(before.some(d => d.date === DATE));

    const r = await b.ops([{ type: 'deleteDay', date: DATE }]);
    assert.deepEqual(r.data.rejected, []);

    const after = (await a.req('GET', '/api/days')).data.days;
    assert.ok(!after.some(d => d.date === DATE));
    let { day } = (await a.state()).data;
    assert.equal(day.exists, false);
    assert.deepEqual(day.done, {});
    assert.deepEqual(day.photos, {});

    // Borrar un día que no existe no da error; una fecha mala sí.
    const again = await b.ops([{ type: 'deleteDay', date: DATE }, { type: 'deleteDay', date: 'hoy' }]);
    assert.deepEqual(again.data.rejected.map(x => x.index), [1]);

    // Si se vuelve a marcar algo ese día, sale de nuevo en el historial, limpio.
    await a.ops([{ type: 'check', date: DATE, itemId: items[0].id, at: 7 }]);
    ({ day } = (await a.state()).data);
    assert.deepEqual(Object.keys(day.done), [items[0].id]);
    assert.equal(day.closedAt, null);
  });

  test('archivos estáticos: ruta mal codificada y salir de public/', async () => {
    assert.equal(await rawGet(srv.port, '/%E0%A4%A'), 400);
    assert.equal(await rawGet(srv.port, '/..%2fserver%2fserver.js'), 403);
    assert.equal(await rawGet(srv.port, '/'), 200);
  });
});

describe('intentos de PIN', () => {
  test('cambiar el principio de X-Forwarded-For no salta el límite por IP', async () => {
    const srv = await startServer();
    try {
      const c = phone(srv.base);
      for (let i = 0; i < 8; i++) {
        const r = await c.login('000000', { 'x-forwarded-for': `9.9.9.${i}, 10.0.0.1` });
        assert.equal(r.status, 401);
      }
      const r = await c.login(PIN, { 'x-forwarded-for': '9.9.9.99, 10.0.0.1' });
      assert.equal(r.status, 429);
      // Otra IP sí puede entrar.
      assert.equal((await c.login(PIN, { 'x-forwarded-for': '10.0.0.2' })).status, 200);
    } finally { await srv.stop(); }
  });

  test('el límite total frena a quien cambia de IP', async () => {
    const srv = await startServer({ LOGIN_GLOBAL_MAX: '5' });
    try {
      const c = phone(srv.base);
      for (let i = 0; i < 5; i++) {
        assert.equal((await c.login('000000', { 'x-forwarded-for': `10.0.1.${i}` })).status, 401);
      }
      assert.equal((await c.login(PIN, { 'x-forwarded-for': '10.0.2.1' })).status, 429);
    } finally { await srv.stop(); }
  });
});
