'use strict';

/* =========================================================================
   Cierre — checklist diaria de cierre con fotos de evidencia.
   Los datos viven en el servidor del local. El móvil guarda una copia
   (IndexedDB) y una cola de cambios para poder trabajar sin conexión.
   ========================================================================= */

// Antes de esta hora, el cierre cuenta como del día anterior
// (cerrar a las 00:30 sigue siendo el cierre de "ayer").
const CUTOFF_HOUR = 6;
const PHOTO_MAX_SIDE = 1280;
const PHOTO_QUALITY = 0.72;
const SYNC_EVERY_MS = 20000;
const KEEP_LOCAL_PHOTOS_DAYS = 3;
const MAX_BATCH = 100; // cambios por petición al servidor

/* ---------------------------- IndexedDB ---------------------------- */

let dbPromise;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('cierre', 2);
      req.onupgradeneeded = e => {
        const db = req.result;
        if (e.oldVersion < 1) {
          db.createObjectStore('kv');
          db.createObjectStore('days', { keyPath: 'date' });
          db.createObjectStore('photos', { keyPath: 'id' }).createIndex('date', 'date');
        }
        if (e.oldVersion < 2) db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    let result;
    if (req) req.onsuccess = () => { result = req.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}
const dbGet = (store, key) => run(store, 'readonly', s => s.get(key));
const dbPut = (store, val, key) => run(store, 'readwrite', s => (key === undefined ? s.put(val) : s.put(val, key)));
const dbDel = (store, key) => run(store, 'readwrite', s => s.delete(key));
const dbAll = store => run(store, 'readonly', s => s.getAll());
const dbCount = store => run(store, 'readonly', s => s.count());

/* ----------------------------- helpers ----------------------------- */

const $ = sel => document.querySelector(sel);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseYmd = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const hm = ts => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const longDate = s => { const t = parseYmd(s).toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' }); return t[0].toUpperCase() + t.slice(1); };
const shortDate = s => parseYmd(s).toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric' });

function businessDate(now = new Date()) {
  const d = new Date(now);
  if (d.getHours() < CUTOFF_HOUR) d.setDate(d.getDate() - 1);
  return ymd(d);
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2400);
}

const ICON = {
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  cam: '<svg viewBox="0 0 24 24"><path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2.2l1.4-2h5.8l1.4 2h2.2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="12.8" r="3.4"/></svg>',
  up: '<svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>',
  chev: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  // Iconos tal como se ven en iOS, para que la guía de instalación se entienda.
  share: '<svg viewBox="0 0 24 24"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M8.5 10H6.5A1.5 1.5 0 0 0 5 11.5v8A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-8a1.5 1.5 0 0 0-1.5-1.5h-2"/></svg>',
  addSquare: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="3.5"/><path d="M12 8.5v7M8.5 12h7"/></svg>',
  install: '<svg viewBox="0 0 24 24"><path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19h14"/></svg>',
};

/* ------------------------------ estado ------------------------------ */

const state = {
  items: [],          // plantilla de tareas: {id, text, needsPhoto}
  name: '',           // quién usa este móvil
  today: null,        // cierre del día actual
  tab: 'hoy',
  detail: null,       // fecha abierta desde el historial
  detailDay: null,
  auth: null,         // null = aún no se sabe, false = pedir PIN
  online: navigator.onLine,
  pending: 0,         // cambios sin subir
  synced: false,      // ya se ha hablado con el servidor alguna vez
};
const photoUrls = new Map(); // id de foto -> URL (local o del servidor)
let photoTarget = null;      // {day, itemId}
let viewerPhoto = null;      // {day, itemId, photoId}
let shareCache = null;       // datos preparados para compartir sin perder el gesto en iOS
let localVersion = 0;        // sube con cada cambio hecho en este móvil

function newDay(date) {
  return { date, items: [], done: {}, photos: {}, closedAt: null, closedBy: '', note: '' };
}

// Mantiene la lista del día en sintonía con la plantilla mientras no esté cerrado.
function syncDayItems(day) {
  if (day.closedAt) return;
  const tpl = state.items.map(i => ({ ...i }));
  const orphans = day.items.filter(i =>
    !tpl.some(t => t.id === i.id) && (day.done[i.id] || (day.photos[i.id] || []).length));
  day.items = [...tpl, ...orphans];
}

async function loadToday() {
  const date = businessDate();
  const day = (await dbGet('days', date)) || newDay(date);
  syncDayItems(day);
  state.today = day;
}

async function saveDay(day) {
  shareCache = null;
  localVersion++;
  await dbPut('days', day);
}

const isDone = (day, id) => !!day.done[id];
const doneCount = day => day.items.filter(i => isDone(day, i.id)).length;
const pendingItems = day => day.items.filter(i => !isDone(day, i.id));

/* --------------------------- servidor --------------------------- */

class AuthError extends Error {}

async function api(path, opts = {}) {
  const res = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...opts });
  if (res.status === 401) throw new AuthError('auth');
  if (!res.ok) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
  return (res.headers.get('content-type') || '').includes('json') ? res.json() : res;
}
const postJson = (path, body) => api(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
// Un 4xx (salvo 401/429) significa que el cambio no es válido: reintentarlo no sirve.
const isRejected = e => !(e instanceof AuthError) && e.status >= 400 && e.status < 500 && e.status !== 429;

async function queue(op) {
  await dbPut('outbox', { ...op, by: op.by ?? state.name });
  state.pending = await dbCount('outbox');
  updateSyncBadge();
  scheduleSync(400);
}

// Sube la cola en orden. Las fotos van una a una; el resto, en lotes.
async function flush() {
  const ops = await dbAll('outbox');
  let i = 0;
  while (i < ops.length) {
    if (ops[i].type === 'photo') {
      const op = ops[i++];
      const p = await dbGet('photos', op.id);
      if (p && p.blob) {
        const qs = new URLSearchParams({ date: op.date, item: op.itemId, at: op.at, by: op.by || '' });
        try {
          await api(`/api/photos/${op.id}?${qs}`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: p.blob });
          p.uploaded = true;
          await dbPut('photos', p);
        } catch (e) { if (!isRejected(e)) throw e; console.warn('Foto rechazada', e); }
      }
      await dbDel('outbox', op.seq);
    } else {
      const batch = [];
      while (i < ops.length && ops[i].type !== 'photo' && batch.length < MAX_BATCH) batch.push(ops[i++]);
      // El servidor descarta por separado los cambios no válidos y dice cuántos
      // ha procesado: solo esos salen de la cola.
      let done = batch.length;
      try {
        const r = await postJson('/api/ops', { ops: batch.map(({ seq, ...o }) => o) });
        if (r.rejected && r.rejected.length) console.warn('Cambios rechazados', r.rejected);
        if (Number.isInteger(r.applied)) done = Math.min(r.applied, batch.length);
      } catch (e) { if (!isRejected(e)) throw e; console.warn('Lote rechazado', e, batch); }
      for (const o of batch.slice(0, done)) await dbDel('outbox', o.seq);
      if (done < batch.length) return; // el resto, en la próxima sincronización
    }
  }
}

let syncing = false, syncAgain = false, syncTimer;
function scheduleSync(ms = 0) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, ms);
}

async function sync() {
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try {
    await flush();
    const before = localVersion;
    const data = await api(`/api/state?date=${businessDate()}`);
    state.online = true;
    if (state.auth !== true) { state.auth = true; await render(); }
    if (localVersion === before && (await dbCount('outbox')) === 0) await applyServerState(data);
    if (!state.synced) { state.synced = true; cleanupLocalPhotos(); }
  } catch (e) {
    if (e instanceof AuthError) {
      if (state.auth !== false) { state.auth = false; await render(); }
    } else {
      state.online = false;
    }
  } finally {
    syncing = false;
    state.pending = await dbCount('outbox');
    updateSyncBadge();
    if (syncAgain) { syncAgain = false; scheduleSync(0); }
  }
}

const dayKey = d => d && JSON.stringify([d.date, d.items, d.done, d.photos, d.closedAt, d.closedBy, d.note]);

async function applyServerState({ items, day }) {
  const changed = JSON.stringify(items) !== JSON.stringify(state.items) || dayKey(day) !== dayKey(state.today);
  if (!changed) return;
  state.items = items;
  await dbPut('kv', items, 'items');
  const { exists, ...plain } = day;
  state.today = plain;
  shareCache = null;
  if (exists) await dbPut('days', plain);
  softRender();
}

// Repinta salvo si el usuario está escribiendo o tiene algo abierto encima.
function softRender() {
  const typing = document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
  if (typing || !$('#sheet').hidden || !$('#viewer').hidden) return;
  if (state.tab === 'hoy' || state.tab === 'ajustes') render();
}

function updateSyncBadge() {
  const el = $('#sync');
  let text = '';
  if (state.auth !== false) {
    if (!state.online) text = state.pending ? `Sin conexión · ${state.pending} por subir` : 'Sin conexión';
    else if (state.pending) text = `Subiendo ${state.pending}…`;
  }
  el.textContent = text;
  el.hidden = !text;
  el.classList.toggle('off', !state.online);
}

// Las fotos ya subidas se borran del móvil pasados unos días (siguen en el servidor).
async function cleanupLocalPhotos() {
  const limit = ymd(new Date(Date.now() - KEEP_LOCAL_PHOTOS_DAYS * 864e5));
  for (const p of await dbAll('photos')) {
    if (p.uploaded && p.date < limit) {
      await dbDel('photos', p.id);
      const u = photoUrls.get(p.id);
      if (u && u.startsWith('blob:')) URL.revokeObjectURL(u);
      photoUrls.delete(p.id);
    }
  }
}

async function photoUrl(id) {
  if (photoUrls.has(id)) return photoUrls.get(id);
  const p = await dbGet('photos', id);
  const url = p && p.blob ? URL.createObjectURL(p.blob) : `/api/photos/${id}`;
  photoUrls.set(id, url);
  return url;
}

async function photoBlob(id) {
  const p = await dbGet('photos', id);
  if (p && p.blob) return p.blob;
  try { return await (await api(`/api/photos/${id}`)).blob(); } catch { return null; }
}

/* ------------------------------ instalar ------------------------------ */
// Android (Chrome, Edge, Samsung Internet): el navegador avisa con
// beforeinstallprompt y el botón abre su ventana de instalación.
// iPhone/iPad: Apple no deja instalar desde la página, así que el botón
// abre una guía con los pasos.

let installPrompt = null;    // evento guardado para lanzar la instalación en Android
const INSTALL_LATER_KEY = 'cierre-install-later';
const INSTALL_LATER_DAYS = 7;

const ua = navigator.userAgent;
const isIos = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/i.test(ua);
const isStandalone = () => window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const canInstall = () => !isStandalone() && (isIos || isAndroid || !!installPrompt);

function installLater() {
  const t = Number(localStorage.getItem(INSTALL_LATER_KEY)) || 0;
  return Date.now() - t < INSTALL_LATER_DAYS * 864e5;
}

// Aviso de la pantalla de inicio (y de la de entrada). "Ahora no" lo esconde unos días.
function installCard() {
  if (!canInstall() || installLater()) return '';
  return `
    <div class="install-card">
      <img src="icons/icon-192.png" alt="" width="44" height="44">
      <div class="txt"><b>Instala Cierre</b><span>Tenla en la pantalla de inicio, como una app.</span></div>
      <button class="btn primary small" data-act="install">Instalar</button>
      <button class="icon-btn close" data-act="install-later" aria-label="Ahora no">${ICON.x}</button>
    </div>`;
}

async function install() {
  if (installPrompt) {
    const p = installPrompt;
    installPrompt = null;   // cada aviso solo se puede usar una vez
    p.prompt();
    const { outcome } = await p.userChoice;
    if (outcome !== 'accepted') render();
    return;
  }
  openInstallGuide();
}

function openInstallGuide() {
  const step = (n, html) => `<li><span class="n">${n}</span><span>${html}</span></li>`;
  let steps;
  if (isIos) {
    const chrome = /CriOS/.test(ua);
    steps = [
      chrome
        ? `Toca <b>Compartir</b> <span class="ico">${ICON.share}</span> arriba a la derecha, en la barra de direcciones.`
        : `Toca <b>Compartir</b> <span class="ico">${ICON.share}</span> en la barra de Safari. Si no lo ves, toca antes <b>···</b>.`,
      `Baja un poco y toca <b>Añadir a pantalla de inicio</b> <span class="ico">${ICON.addSquare}</span>. Si no está, toca <b>Ver más</b>.`,
      'Deja activado <b>Abrir como app web</b> si aparece, y toca <b>Añadir</b>.',
    ];
  } else {
    steps = [
      'Abre el menú del navegador <b>⋮</b> (arriba a la derecha).',
      'Toca <b>Instalar aplicación</b> o <b>Añadir a pantalla de inicio</b>.',
      'Confirma con <b>Instalar</b>.',
    ];
  }
  openSheet(`
    <div class="stack install-guide">
      <div>
        <h2>Instalar Cierre</h2>
        <p>Así tendrás el icono en la pantalla de inicio y se abrirá a pantalla completa, como una app.</p>
      </div>
      <ol>${steps.map((s, i) => step(i + 1, s)).join('')}</ol>
      <p class="small-text">${isIos
        ? '¿No sale la opción? Abre esta página en <b>Safari</b> (desde WhatsApp o Instagram no se puede).'
        : '¿No sale la opción? Abre esta página en <b>Chrome</b>.'}</p>
      <button type="button" class="btn primary block" data-act="close-sheet">Entendido</button>
    </div>`);
}

window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();       // en vez de la barra del navegador, usamos nuestro botón
  installPrompt = e;
  if (state.today) softRender(); // puede llegar antes de que la app haya arrancado
});

window.addEventListener('appinstalled', () => {
  installPrompt = null;
  closeSheet();
  toast('Cierre instalada ✓ Ábrela desde la pantalla de inicio');
  render();
});

/* ------------------------------ render ------------------------------ */

function setHeader(title, subtitle, back = false) {
  $('#title').textContent = title;
  $('#subtitle').textContent = subtitle || '';
  $('#back').hidden = !back;
  document.title = title;
}

async function render() {
  const main = $('#main');
  document.querySelectorAll('.tabbar button').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === state.tab));
  if (state.auth === false) main.innerHTML = installCard() + renderLogin();
  else if (state.tab === 'hoy') main.innerHTML = installCard() + await renderToday();
  else if (state.tab === 'historial' && state.detail) main.innerHTML = await renderDetail(state.detail);
  else if (state.tab === 'historial') main.innerHTML = await renderHistory();
  else main.innerHTML = await renderSettings();
  // Después de pintar: el historial puede descubrir que la sesión ha caducado.
  document.querySelector('.tabbar').hidden = state.auth === false;
  updateSyncBadge();
}

function renderLogin() {
  setHeader('Cierre', 'Acceso del local');
  return `
    <form class="card pad login" data-act="login">
      <h2>Entrar</h2>
      <p class="muted">Pide el PIN del local a tu encargado. Solo hace falta una vez en este móvil.</p>
      <label class="muted small-text" for="lpin">PIN del local</label>
      <input class="input" id="lpin" name="pin" type="password" inputmode="numeric" autocomplete="current-password" required>
      <label class="muted small-text" for="lname">Tu nombre</label>
      <input class="input" id="lname" name="name" value="${esc(state.name)}" required placeholder="Ej: Isma" autocomplete="name">
      <p class="error" id="loginError" hidden></p>
      <button class="btn primary block" type="submit">Entrar</button>
    </form>`;
}

async function renderItems(day, editable) {
  const rows = await Promise.all(day.items.map(async it => {
    const done = isDone(day, it.id);
    const photos = day.photos[it.id] || [];
    const urls = await Promise.all(photos.map(photoUrl));
    let meta = '';
    if (done) {
      const d = day.done[it.id];
      meta = `<span class="item-meta">Hecho a las ${hm(d.at)}${d.by ? ' · ' + esc(d.by) : ''}</span>`;
    } else if (it.needsPhoto && !photos.length) {
      meta = '<span class="item-meta need">Foto obligatoria</span>';
    }
    const thumbs = photos.length
      ? `<div class="thumbs">${photos.map((pid, i) =>
          `<button data-act="view" data-id="${it.id}" data-photo="${pid}" aria-label="Ver foto"><img src="${urls[i]}" alt="" loading="lazy"></button>`).join('')}</div>`
      : '';
    return `
      <li class="item ${done ? 'done' : ''}">
        <div class="item-row">
          <button class="item-main" data-act="${editable ? 'toggle' : ''}" data-id="${it.id}" ${editable ? '' : 'disabled'}>
            <span class="check">${ICON.check}</span>
            <span><span class="item-text">${esc(it.text)}</span>${meta}</span>
          </button>
          ${editable ? `<button class="cam ${it.needsPhoto && !photos.length ? 'need' : ''}" data-act="photo" data-id="${it.id}" aria-label="Añadir foto">${ICON.cam}</button>` : ''}
        </div>
        ${thumbs}
      </li>`;
  }));
  return `<ul class="list">${rows.join('')}</ul>`;
}

function progressCard(day) {
  const n = doneCount(day), total = day.items.length;
  const pct = total ? Math.round((n / total) * 100) : 0;
  return `
    <div class="card progress-card">
      <div><div class="big">${n}/${total}</div><div class="label">comprobado</div></div>
      <div class="bar ${n === total && total ? 'full' : ''}"><i style="width:${pct}%"></i></div>
    </div>`;
}

function closedBanner(day) {
  const pend = pendingItems(day);
  const cls = pend.length ? 'warn' : 'ok';
  const title = pend.length ? `Cerrado con ${pend.length} pendiente${pend.length > 1 ? 's' : ''}` : 'Cierre completado';
  return `
    <div class="banner ${cls}">
      <strong>${title}</strong>
      <p>${day.closedBy ? esc(day.closedBy) + ' · ' : ''}${new Date(day.closedAt).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</p>
      ${day.note ? `<p><b>Nota:</b> ${esc(day.note)}</p>` : ''}
    </div>`;
}

async function renderToday() {
  const day = state.today;
  setHeader('Cierre', longDate(day.date));
  if (!day.items.length) {
    return state.synced
      ? `<div class="empty">No hay tareas en la lista.<br><br>
          <button class="btn primary" data-act="goto" data-tab="ajustes">Añadir tareas</button></div>`
      : '<div class="empty">Cargando lista…</div>';
  }
  let html = progressCard(day) + await renderItems(day, !day.closedAt);
  if (day.closedAt) {
    html += closedBanner(day) + `
      <div class="actions-row">
        <button class="btn primary" data-act="share" data-date="${day.date}" style="flex:1">Enviar resumen</button>
        <button class="btn" data-act="reopen">Reabrir</button>
      </div>`;
    prepareShare(day);
  } else {
    const all = doneCount(day) === day.items.length;
    html += `<div class="finish">
      <button class="btn ${all ? 'okc' : 'primary'} block" data-act="finish">
        ${all ? 'Finalizar cierre' : `Finalizar cierre (${pendingItems(day).length} pendientes)`}
      </button></div>`;
  }
  return html;
}

function summarizeLocal(d) {
  return {
    date: d.date, total: d.items.length, done: doneCount(d),
    photos: Object.values(d.photos).reduce((a, p) => a + p.length, 0),
    closedAt: d.closedAt, closedBy: d.closedBy,
  };
}

async function renderHistory() {
  setHeader('Historial', 'Cierres anteriores');
  let days, offline = false;
  try { days = (await api('/api/days')).days; }
  catch (e) {
    if (e instanceof AuthError) { state.auth = false; return renderLogin(); }
    offline = true;
    days = (await dbAll('days')).map(summarizeLocal).sort((a, b) => b.date.localeCompare(a.date));
  }
  // Los cierres eliminados en este móvil que aún no han llegado al servidor no se enseñan.
  const deleting = new Set((await dbAll('outbox')).filter(o => o.type === 'deleteDay').map(o => o.date));
  days = days.filter(d => !deleting.has(d.date));
  const note = offline ? '<p class="muted small-text" style="margin:0 4px 10px">Sin conexión: solo se ven los cierres guardados en este móvil.</p>' : '';
  if (!days.length) return note + '<div class="empty">Todavía no hay cierres guardados.</div>';
  const rows = days.map(d => {
    let badge;
    if (!d.closedAt) badge = '<span class="badge open">Sin finalizar</span>';
    else if (d.done < d.total) badge = `<span class="badge warn">${d.total - d.done} pendiente${d.total - d.done > 1 ? 's' : ''}</span>`;
    else badge = '<span class="badge ok">Completo</span>';
    return `
      <button class="day-row" data-act="open-day" data-date="${d.date}">
        <span class="d"><b>${longDate(d.date)}</b>
          <span>${d.done}/${d.total} hechas${d.photos ? ` · ${d.photos} foto${d.photos > 1 ? 's' : ''}` : ''}${d.closedBy ? ' · ' + esc(d.closedBy) : ''}</span></span>
        ${badge}<span class="chev">${ICON.chev}</span>
      </button>`;
  });
  return note + `<div class="card">${rows.join('')}</div>`;
}

async function renderDetail(date) {
  let day;
  if (state.today && state.today.date === date) day = state.today;
  else {
    try { day = (await api(`/api/days/${date}`)).day; }
    catch (e) { day = await dbGet('days', date); }
  }
  if (!day) { state.detail = null; return renderHistory(); }
  state.detailDay = day;
  setHeader(shortDate(date), longDate(date), true);
  prepareShare(day);
  return progressCard(day)
    + (day.closedAt ? closedBanner(day) : '<div class="banner warn"><strong>Cierre sin finalizar</strong></div>')
    + await renderItems(day, false)
    + `<div class="finish">
        <button class="btn primary block" data-act="share" data-date="${date}">Enviar resumen</button>
        <button class="btn danger block" data-act="delete-day" data-date="${date}" style="margin-top:10px">${ICON.trash} Eliminar este cierre</button>
      </div>`;
}

// Quita un cierre del historial, en este móvil y (al sincronizar) en el servidor.
async function deleteDay(date) {
  if (!confirm(`¿Eliminar el cierre del ${longDate(date).toLowerCase()}?\n\nDesaparece del historial en todos los móviles.`)) return;
  await dbDel('days', date);
  for (const p of await dbAll('photos')) {
    if (p.date !== date) continue;
    await dbDel('photos', p.id); // si estaba por subir, ya no se sube
    const u = photoUrls.get(p.id);
    if (u && u.startsWith('blob:')) URL.revokeObjectURL(u);
    photoUrls.delete(p.id);
  }
  if (state.today && state.today.date === date) {
    state.today = newDay(date);
    syncDayItems(state.today);
  }
  shareCache = null;
  localVersion++;
  await queue({ type: 'deleteDay', date });
  state.detail = null;
  state.detailDay = null;
  window.scrollTo(0, 0);
  toast('Cierre eliminado');
  return render();
}

async function renderSettings() {
  setHeader('Ajustes', 'Lista de cierre y datos');
  const n = state.items.length;
  const rows = state.items.map((it, i) => `
    <div class="edit-row">
      <input class="input" value="${esc(it.text)}" data-act="rename" data-id="${it.id}" aria-label="Nombre de la tarea">
      <button class="icon-btn ${it.needsPhoto ? 'on' : ''}" data-act="need-photo" data-id="${it.id}" aria-label="Foto obligatoria" aria-pressed="${it.needsPhoto}">${ICON.cam}</button>
      <button class="icon-btn" data-act="move" data-dir="-1" data-id="${it.id}" ${i === 0 ? 'disabled' : ''} aria-label="Subir">${ICON.up}</button>
      <button class="icon-btn" data-act="move" data-dir="1" data-id="${it.id}" ${i === n - 1 ? 'disabled' : ''} aria-label="Bajar">${ICON.down}</button>
      <button class="icon-btn del" data-act="remove" data-id="${it.id}" aria-label="Borrar">${ICON.trash}</button>
    </div>`).join('');

  const status = !state.online
    ? `Sin conexión. ${state.pending ? `${state.pending} cambio${state.pending > 1 ? 's' : ''} se subirán al volver la conexión.` : ''}`
    : state.pending ? `Subiendo ${state.pending} cambio${state.pending > 1 ? 's' : ''}…` : 'Todo sincronizado con el servidor ✓';

  return `
    <div class="section-title">Quién usa este móvil</div>
    <div class="card"><div class="field">
      <label for="name">Tu nombre (aparece en cada comprobación)</label>
      <input class="input" id="name" data-act="set-name" value="${esc(state.name)}" placeholder="Ej: Isma" autocomplete="name">
    </div></div>

    <div class="section-title">Tareas del cierre</div>
    <div class="card">
      ${rows || '<div class="pad muted">No hay tareas.</div>'}
      <form class="add-row" data-act="add">
        <input class="input" name="text" placeholder="Nueva tarea…" autocomplete="off" enterkeyhint="done" maxlength="120">
        <button class="btn primary small" type="submit">Añadir</button>
      </form>
    </div>
    <p class="legend">${ICON.cam} activado = foto obligatoria para marcarla</p>

    ${canInstall() ? `
    <div class="section-title">Instalar en el móvil</div>
    <div class="card pad">
      <p class="muted small-text" style="margin:0 0 12px">Pon el icono de Cierre en la pantalla de inicio para abrirla como una app.</p>
      <button class="btn primary block" data-act="install">${ICON.install} Instalar Cierre</button>
    </div>` : ''}

    <div class="section-title">Datos</div>
    <div class="card pad">
      <p class="small-text" style="margin:0 0 6px"><b>${status}</b></p>
      <p class="muted small-text" style="margin:0 0 12px">Los cierres y las fotos se guardan en el servidor del local. Este móvil guarda una copia para poder trabajar sin conexión.</p>
      <button class="btn danger block" data-act="logout">Cerrar sesión en este móvil</button>
    </div>`;
}

/* -------------------------- compartir resumen -------------------------- */

function summaryText(day) {
  const n = doneCount(day), total = day.items.length;
  const lines = [`🍕 Cierre ${shortDate(day.date)} — ${n}/${total} comprobado`];
  if (day.closedAt) lines.push(`Finalizado${day.closedBy ? ' por ' + day.closedBy : ''} a las ${hm(day.closedAt)}`);
  else lines.push('⚠️ Cierre sin finalizar');
  lines.push('');
  for (const it of day.items) {
    const d = day.done[it.id];
    const nP = (day.photos[it.id] || []).length;
    lines.push(`${d ? '✅' : '❌'} ${it.text}${d ? ' (' + hm(d.at) + ')' : ''}${nP ? ' 📷' + (nP > 1 ? '×' + nP : '') : ''}`);
  }
  if (day.note) lines.push('', `Nota: ${day.note}`);
  return lines.join('\n');
}

// iOS exige que navigator.share se llame justo tras el toque, así que
// los archivos se preparan antes, al pintar la pantalla.
async function prepareShare(day) {
  const date = day.date;
  const text = summaryText(day);
  const files = [];
  for (const it of day.items) {
    const ids = day.photos[it.id] || [];
    for (let i = 0; i < ids.length; i++) {
      const blob = await photoBlob(ids[i]);
      if (!blob) continue;
      const slug = it.text.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      files.push(new File([blob], `${date}_${slug}${ids.length > 1 ? '_' + (i + 1) : ''}.jpg`, { type: 'image/jpeg' }));
    }
  }
  shareCache = { date, text, files };
}

async function share(date) {
  const c = shareCache && shareCache.date === date ? shareCache : null;
  if (!c) {
    toast('Preparando… pulsa otra vez');
    const d = state.today && state.today.date === date ? state.today : state.detailDay;
    if (d && d.date === date) prepareShare(d);
    return;
  }
  try {
    if (c.files.length && navigator.canShare && navigator.canShare({ files: c.files })) {
      await navigator.share({ text: c.text, files: c.files });
    } else if (navigator.share) {
      await navigator.share({ text: c.text });
    } else {
      await navigator.clipboard.writeText(c.text);
      toast('Resumen copiado');
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    try { await navigator.clipboard.writeText(c.text); toast('Resumen copiado'); }
    catch { toast('No se pudo compartir'); }
  }
}

/* ------------------------------- fotos ------------------------------- */

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('imagen no válida')); };
    img.src = url;
  });
}

// Reduce la foto y le estampa fecha, hora, tarea y persona como prueba.
async function processPhoto(file, label) {
  const img = await loadImage(file);
  const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale), h = Math.round(img.naturalHeight * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);

  const now = new Date();
  const stamp = `${now.toLocaleDateString('es-ES')} ${now.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })} · ${label}${state.name ? ' · ' + state.name : ''}`;
  const fs = Math.max(16, Math.round(Math.min(w, h) * 0.035));
  ctx.font = `600 ${fs}px -apple-system, Segoe UI, sans-serif`;
  const tw = ctx.measureText(stamp).width;
  const padd = fs * 0.5;
  ctx.fillStyle = 'rgba(0,0,0,.55)';
  ctx.fillRect(0, h - fs - padd * 2, Math.min(w, tw + padd * 2), fs + padd * 2);
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.fillText(stamp, padd, h - padd - fs / 2, w - padd * 2);

  return new Promise((resolve, reject) =>
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('no se pudo comprimir'))), 'image/jpeg', PHOTO_QUALITY));
}

async function addPhoto(file) {
  const { day, itemId } = photoTarget || {};
  photoTarget = null;
  if (!day || !file) return;
  const item = day.items.find(i => i.id === itemId);
  if (!item) return;
  toast('Guardando foto…');
  try {
    const blob = await processPhoto(file, item.text);
    const id = uid();
    const at = Date.now();
    await dbPut('photos', { id, date: day.date, itemId, at, blob, uploaded: false });
    (day.photos[itemId] = day.photos[itemId] || []).push(id);
    if (!day.done[itemId]) day.done[itemId] = { at, by: state.name };
    await saveDay(day);
    // Subir la foto también marca la tarea como hecha en el servidor.
    await queue({ type: 'photo', id, date: day.date, itemId, at });
    toast('Foto guardada ✓');
  } catch (e) {
    console.error(e);
    toast('No se pudo guardar la foto');
  }
  render();
}

async function openViewer(day, itemId, photoId) {
  viewerPhoto = { day, itemId, photoId };
  const item = day.items.find(i => i.id === itemId);
  $('#viewerImg').src = await photoUrl(photoId);
  $('#viewerCaption').textContent = item ? item.text : '';
  $('#viewerDelete').hidden = !!day.closedAt || state.tab !== 'hoy';
  $('#viewer').hidden = false;
}

function closeViewer() {
  $('#viewer').hidden = true;
  viewerPhoto = null;
}

async function deletePhotoFromViewer() {
  if (!viewerPhoto) return;
  if (!confirm('¿Borrar esta foto?')) return;
  const { day, itemId, photoId } = viewerPhoto;
  day.photos[itemId] = (day.photos[itemId] || []).filter(id => id !== photoId);
  const item = day.items.find(i => i.id === itemId);
  const ops = [{ type: 'deletePhoto', id: photoId }];
  // Si la tarea exige foto y ya no tiene ninguna, deja de estar hecha.
  if (item && item.needsPhoto && !day.photos[itemId].length) {
    delete day.done[itemId];
    ops.push({ type: 'uncheck', date: day.date, itemId });
  }
  await saveDay(day);
  // Si la foto aún no se había subido, basta con quitarla de la cola.
  const pendingUpload = (await dbAll('outbox')).find(o => o.type === 'photo' && o.id === photoId);
  if (pendingUpload) await dbDel('outbox', pendingUpload.seq);
  else await queue(ops[0]);
  if (ops[1]) await queue(ops[1]);
  await dbDel('photos', photoId);
  const u = photoUrls.get(photoId);
  if (u && u.startsWith('blob:')) URL.revokeObjectURL(u);
  photoUrls.delete(photoId);
  closeViewer();
  render();
}

/* ------------------------------- sheet ------------------------------- */

function openSheet(html) {
  $('#sheetBody').innerHTML = html;
  $('#sheet').hidden = false;
}
function closeSheet() { $('#sheet').hidden = true; }

function openFinishSheet() {
  const day = state.today;
  const pend = pendingItems(day);
  openSheet(`
    <form class="stack" data-act="confirm-finish">
      <div>
        <h2>${pend.length ? 'Faltan cosas por comprobar' : 'Finalizar cierre'}</h2>
        ${pend.length
          ? `<p>Estas tareas no están marcadas:</p><ul>${pend.map(i => `<li>${esc(i.text)}</li>`).join('')}</ul>`
          : '<p>Todo comprobado. ¡Buen trabajo!</p>'}
      </div>
      <div>
        <label class="muted small-text" for="fname">Quién cierra</label>
        <input class="input" id="fname" name="name" value="${esc(state.name)}" required placeholder="Tu nombre" autocomplete="name">
      </div>
      <div>
        <label class="muted small-text" for="fnote">${pend.length ? 'Explica por qué quedan pendientes (obligatorio)' : 'Nota (opcional)'}</label>
        <textarea class="input" id="fnote" name="note" ${pend.length ? 'required' : ''} placeholder="${pend.length ? 'Ej: la moto 2 no arranca, se queda fuera con candado' : 'Algo a tener en cuenta para mañana…'}"></textarea>
      </div>
      <div class="row">
        <button type="button" class="btn" data-act="close-sheet">${pend.length ? 'Volver' : 'Cancelar'}</button>
        <button type="submit" class="btn ${pend.length ? 'primary' : 'okc'}">Finalizar</button>
      </div>
    </form>`);
}

/* ------------------------------ acciones ------------------------------ */

// Guarda la plantilla en el móvil y manda solo el cambio hecho (no la lista
// entera), para no pisar lo que otro móvil haya cambiado mientras tanto.
async function saveItems(op) {
  localVersion++;
  await dbPut('kv', state.items, 'items');
  await queue(op);
  if (state.today && !state.today.closedAt) {
    syncDayItems(state.today);
    await dbPut('days', state.today);
  }
}

async function onClick(e) {
  const el = e.target.closest('[data-act], [data-tab]');
  if (!el) return;

  if (el.dataset.tab && !el.dataset.act) {
    state.tab = el.dataset.tab;
    state.detail = null;
    if (state.tab === 'hoy' && state.today.date !== businessDate()) await loadToday();
    window.scrollTo(0, 0);
    if (state.tab === 'hoy') scheduleSync(0);
    return render();
  }

  const act = el.dataset.act, id = el.dataset.id;
  const day = state.tab === 'hoy' ? state.today : null;

  switch (act) {
    case 'goto':
      state.tab = el.dataset.tab; state.detail = null; return render();

    case 'toggle': {
      if (!day || day.closedAt) return;
      const item = day.items.find(i => i.id === id);
      if (!item) return render();
      if (day.done[id]) {
        delete day.done[id];
        await saveDay(day);
        await queue({ type: 'uncheck', date: day.date, itemId: id });
      } else if (item.needsPhoto && !(day.photos[id] || []).length) {
        photoTarget = { day, itemId: id };
        $('#photoInput').click();
        return;
      } else {
        const at = Date.now();
        day.done[id] = { at, by: state.name };
        await saveDay(day);
        await queue({ type: 'check', date: day.date, itemId: id, at });
      }
      return render();
    }

    case 'photo':
      photoTarget = { day, itemId: id };
      $('#photoInput').click();
      return;

    case 'view':
      return openViewer(day || state.detailDay, id, el.dataset.photo);

    case 'finish':
      return openFinishSheet();

    case 'close-sheet':
      return closeSheet();

    case 'install':
      return install();

    case 'install-later':
      localStorage.setItem(INSTALL_LATER_KEY, String(Date.now()));
      return render();

    case 'reopen':
      if (!confirm('¿Reabrir el cierre de hoy para seguir marcando?')) return;
      day.closedAt = null;
      syncDayItems(day);
      await saveDay(day);
      await queue({ type: 'reopen', date: day.date });
      return render();

    case 'share':
      return share(el.dataset.date);

    case 'open-day':
      state.detail = el.dataset.date;
      window.scrollTo(0, 0);
      return render();

    case 'delete-day':
      return deleteDay(el.dataset.date);

    case 'need-photo': {
      const it = state.items.find(i => i.id === id);
      if (!it) return render();
      it.needsPhoto = !it.needsPhoto;
      await saveItems({ type: 'itemUpdate', id, needsPhoto: it.needsPhoto });
      return render();
    }

    case 'move': {
      const i = state.items.findIndex(x => x.id === id);
      const dir = Number(el.dataset.dir);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= state.items.length) return;
      [state.items[i], state.items[j]] = [state.items[j], state.items[i]];
      await saveItems({ type: 'itemMove', id, dir });
      return render();
    }

    case 'remove': {
      const it = state.items.find(i => i.id === id);
      if (!it) return render();
      if (!confirm(`¿Quitar "${it.text}" de la lista de cierre?`)) return;
      state.items = state.items.filter(i => i.id !== id);
      await saveItems({ type: 'itemRemove', id });
      return render();
    }

    case 'logout': {
      const pending = await dbCount('outbox');
      if (!confirm(pending
        ? `Hay ${pending} cambios sin subir y se perderán. ¿Cerrar sesión igualmente?`
        : '¿Cerrar sesión en este móvil? Hará falta el PIN para volver a entrar.')) return;
      try { await postJson('/api/logout', {}); } catch { /* sin conexión: se borra igual en local */ }
      for (const store of ['outbox', 'days', 'photos']) {
        for (const r of await dbAll(store)) await dbDel(store, r.seq ?? r.date ?? r.id);
      }
      state.auth = false;
      return location.reload();
    }
  }
}

async function onSubmit(e) {
  const form = e.target.closest('form[data-act]');
  if (!form) return;
  e.preventDefault();
  const fd = new FormData(form);

  if (form.dataset.act === 'login') {
    const pin = String(fd.get('pin') || '').trim();
    const name = String(fd.get('name') || '').trim();
    const err = $('#loginError');
    const btn = form.querySelector('button[type=submit]');
    if (!pin || !name) return;
    btn.disabled = true;
    try {
      await postJson('/api/login', { pin, name });
      state.name = name;
      await dbPut('kv', name, 'name');
      state.auth = true;
      await sync();
      await render();
    } catch (ex) {
      err.hidden = false;
      err.textContent = ex instanceof AuthError ? 'PIN incorrecto'
        : ex.status === 429 ? 'Demasiados intentos. Espera unos minutos.'
        : 'No hay conexión con el servidor';
      btn.disabled = false;
    }
    return;
  }

  if (form.dataset.act === 'add') {
    const text = String(fd.get('text') || '').trim();
    if (!text) return;
    const item = { id: uid(), text: text.slice(0, 120), needsPhoto: false };
    state.items.push(item);
    await saveItems({ type: 'itemAdd', item });
    await render();
    const input = document.querySelector('form[data-act="add"] input');
    if (input) input.focus();
    return;
  }

  if (form.dataset.act === 'confirm-finish') {
    const name = String(fd.get('name') || '').trim();
    const note = String(fd.get('note') || '').trim();
    if (!name) return;
    if (pendingItems(state.today).length && !note) return;
    state.name = name;
    await dbPut('kv', name, 'name');
    const day = state.today;
    Object.assign(day, { closedAt: Date.now(), closedBy: name, note });
    await saveDay(day);
    await queue({ type: 'close', date: day.date, at: day.closedAt, by: name, note, items: day.items });
    closeSheet();
    window.scrollTo(0, 0);
    toast('Cierre guardado ✓');
    return render();
  }
}

// Los cambios de texto se guardan al salir del campo (no en cada tecla).
async function onChange(e) {
  const el = e.target;
  if (el.dataset.act === 'rename') {
    const it = state.items.find(i => i.id === el.dataset.id);
    const text = el.value.trim();
    if (!it) return;
    if (!text) { el.value = it.text; return; }
    if (text === it.text) return;
    it.text = text;
    await saveItems({ type: 'itemUpdate', id: it.id, text });
  } else if (el.dataset.act === 'set-name') {
    state.name = el.value.trim();
    await dbPut('kv', state.name, 'name');
  }
}

/* ------------------------------- inicio ------------------------------- */

async function init() {
  state.items = (await dbGet('kv', 'items')) || [];
  state.name = (await dbGet('kv', 'name')) || '';
  state.pending = await dbCount('outbox');
  await loadToday();

  document.addEventListener('click', onClick);
  document.addEventListener('submit', onSubmit);
  document.addEventListener('change', onChange);

  $('#photoInput').addEventListener('change', e => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    addPhoto(file);
  });
  $('#back').addEventListener('click', () => { state.detail = null; render(); });
  $('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSheet(); });
  $('#viewerClose').addEventListener('click', closeViewer);
  $('#viewerDelete').addEventListener('click', deletePhotoFromViewer);

  // Al volver a la app: pasa al día nuevo si toca y sincroniza.
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    if (state.today.date !== businessDate()) {
      await loadToday();
      if (state.tab === 'hoy') render();
    }
    scheduleSync(0);
  });
  window.addEventListener('online', () => scheduleSync(0));
  window.addEventListener('offline', () => { state.online = false; updateSyncBadge(); });
  setInterval(() => { if (document.visibilityState === 'visible') scheduleSync(0); }, SYNC_EVERY_MS);

  await render();
  sync();

  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('SW', err));
  }
}

init().catch(err => {
  console.error(err);
  $('#main').innerHTML = `<div class="empty">Error al iniciar: ${esc(err.message)}</div>`;
});
