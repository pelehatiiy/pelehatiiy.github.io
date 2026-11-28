// Логіка кімнати дошки. Виконується в браузері вчителя (він «господар» дошки),
// учні підключаються до нього напряму через WebRTC (PeerJS).
// Дані дошки зберігаються в IndexedDB на пристрої вчителя.

export const PEER_PREFIX = 'pelehatiiy-doshka-v1-';
const MAX_OBJECTS = 20000;
const BGS = ['blank', 'grid', 'lines', 'coords', 'dots'];

export function newId(len = 8) {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let s = '';
  for (let i = 0; i < len; i++) s += abc[bytes[i] % abc.length];
  return s;
}
export function newKey() {
  return [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- IndexedDB ----------
let dbp = null;
function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('doshka', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('rooms');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}
function tx(mode, fn) {
  return db().then((d) => new Promise((res, rej) => {
    const t = d.transaction('rooms', mode);
    const req = fn(t.objectStore('rooms'));
    t.oncomplete = () => res(req && req.result);
    t.onerror = () => rej(t.error);
  }));
}
export const loadRoomData = (id) => tx('readonly', (s) => s.get(id)).catch(() => null);
export const saveRoomData = (data) => tx('readwrite', (s) => s.put(data, data.id));
export const deleteRoomData = (id) => tx('readwrite', (s) => s.delete(id));
export const listRoomData = () => tx('readonly', (s) => s.getAll()).catch(() => []);

export function blankRoom(id, adminKey) {
  return { id, adminKey, createdAt: Date.now(), updatedAt: Date.now(), locked: false, pages: [{ id: newId(6), bg: 'grid' }], objects: [] };
}

// ---------- Кімната ----------
export class Room {
  constructor(data) {
    this.id = data.id;
    this.adminKey = data.adminKey;
    this.createdAt = data.createdAt;
    this.locked = !!data.locked;
    this.pages = data.pages && data.pages.length ? data.pages : [{ id: newId(6), bg: 'grid' }];
    this.objects = new Map((data.objects || []).map((o) => [o.id, o]));
    this.clients = new Set();
    this.lastView = null;
    this.saveTimer = null;
    this.onSaveError = null;
  }

  save(now = false) {
    const write = () => {
      this.saveTimer = null;
      saveRoomData({
        id: this.id, adminKey: this.adminKey, createdAt: this.createdAt, updatedAt: Date.now(),
        locked: this.locked, pages: this.pages, objects: [...this.objects.values()],
      }).catch((e) => this.onSaveError && this.onSaveError(e));
    };
    if (now) { clearTimeout(this.saveTimer); return write(); }
    if (!this.saveTimer) this.saveTimer = setTimeout(write, 1200);
  }

  // client: { send(string), cid, name, teacher }
  attach(client) { client.cid = newId(8); }
  detach(client) {
    if (!this.clients.delete(client)) return;
    this.broadcast({ t: 'users', users: this.userList() });
  }

  userList() { return [...this.clients].map((c) => ({ cid: c.cid, name: c.name, teacher: c.teacher })); }
  sendTo(c, msg) { try { c.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); } catch {} }
  broadcast(msg, except) {
    const data = JSON.stringify(msg);
    for (const c of this.clients) if (c !== except) this.sendTo(c, data);
  }
  validObject(o) {
    return o && typeof o === 'object' && typeof o.id === 'string' && o.id.length < 64 &&
      typeof o.type === 'string' && this.pages.some((pg) => pg.id === o.page);
  }

  handle(ws, m) {
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'hello') {
      ws.name = String(m.name || 'Гість').slice(0, 32);
      ws.teacher = ws.local === true || (!!m.key && m.key === this.adminKey);
      this.clients.add(ws);
      this.sendTo(ws, {
        t: 'init', cid: ws.cid, teacher: ws.teacher, host: ws.local === true, locked: this.locked,
        pages: this.pages, objects: [...this.objects.values()], users: this.userList(), view: this.lastView,
      });
      this.broadcast({ t: 'users', users: this.userList() }, ws);
      return;
    }
    if (!this.clients.has(ws)) return;

    const canEdit = ws.teacher || !this.locked;
    const relay = (extra = {}) => this.broadcast({ ...m, ...extra, from: ws.cid }, ws);

    switch (m.t) {
      case 'add':
      case 'update': {
        if (!canEdit || !Array.isArray(m.objs)) return;
        const ok = [];
        for (const o of m.objs) {
          if (!this.validObject(o)) continue;
          if (m.t === 'add' && this.objects.size >= MAX_OBJECTS) break;
          if (m.t === 'update' && !this.objects.has(o.id)) continue;
          this.objects.set(o.id, o);
          ok.push(o);
        }
        if (ok.length) { relay({ objs: ok }); this.save(); }
        break;
      }
      case 'remove': {
        if (!canEdit || !Array.isArray(m.ids)) return;
        const ids = m.ids.filter((id) => this.objects.delete(id));
        if (ids.length) { relay({ ids }); this.save(); }
        break;
      }
      case 'progress':
      case 'progress-end':
      case 'laser':
        if (canEdit) relay();
        break;
      case 'view':
        if (!ws.teacher) return;
        this.lastView = { page: m.page, x: m.x, y: m.y, w: m.w, h: m.h };
        relay();
        break;
      case 'page-add': {
        if (!canEdit || this.pages.length >= 100) return;
        const pg = { id: newId(6), bg: BGS.includes(m.bg) ? m.bg : 'grid' };
        const idx = Number.isInteger(m.after) ? m.after + 1 : this.pages.length;
        this.pages.splice(Math.max(0, Math.min(idx, this.pages.length)), 0, pg);
        this.broadcast({ t: 'pages', pages: this.pages, added: pg.id, from: ws.cid });
        this.save();
        break;
      }
      case 'page-remove': {
        if (!ws.teacher || this.pages.length <= 1) return;
        this.pages = this.pages.filter((pg) => pg.id !== m.page);
        for (const [id, o] of this.objects) if (o.page === m.page) this.objects.delete(id);
        this.broadcast({ t: 'pages', pages: this.pages, removed: m.page, from: ws.cid });
        this.save();
        break;
      }
      case 'page-bg': {
        if (!canEdit) return;
        const pg = this.pages.find((x) => x.id === m.page);
        if (!pg || !BGS.includes(m.bg)) return;
        pg.bg = m.bg;
        this.broadcast({ t: 'pages', pages: this.pages, from: ws.cid });
        this.save();
        break;
      }
      case 'lock':
        if (!ws.teacher) return;
        this.locked = !!m.locked;
        this.broadcast({ t: 'lock', locked: this.locked });
        this.save();
        break;
      case 'rename':
        ws.name = String(m.name || 'Гість').slice(0, 32);
        this.broadcast({ t: 'users', users: this.userList() });
        break;
    }
  }
}
