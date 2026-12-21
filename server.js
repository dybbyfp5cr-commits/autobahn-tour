// Autobahn Tour – Multiplayer-Server (Räume, Sitzplätze, Weiterleitung)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const INDEX = path.join(__dirname, 'docs', 'index.html');

// Sicherheit: nur GET/HEAD, ein paar Schutz-Header, keine Fehlertexte nach außen
const srv = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  if (req.url.startsWith('/health')) { res.end('ok'); return; }
  // NPC-Stimmen und Geräusche: nur /vo|sfx/<kurzer Name>.mp3 aus docs/vo bzw. docs/sfx (strenge Namensprüfung, kein Pfad-Trick möglich)
  const vm = /^\/(vo|sfx)\/([a-z0-9]{2,8})\.mp3(\?.*)?$/.exec(req.url);
  if (vm) { fs.readFile(path.join(__dirname, 'docs', vm[1], vm[2] + '.mp3'), (e, d) => {
      if (e) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'public, max-age=86400' }); res.end(req.method === 'HEAD' ? undefined : d); }); return; }
  fs.readFile(INDEX, (e, d) => {
    if (e) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : d);
  });
});

// Limits gegen Überlastung: Nachrichtengröße, Verbindungen gesamt/pro IP, Anzahl Räume
const MAX_CONN = 400, MAX_PER_IP = 10, MAX_ROOMS = 300;
const wss = new WebSocketServer({ server: srv, maxPayload: 32 * 1024 });
wss.on('error', e => console.error('wss error', e && e.message));
srv.on('clientError', (e, sock) => { try { sock.destroy(); } catch {} }); // kaputte HTTP-Anfragen einfach verwerfen
const rooms = new Map();
const perIp = new Map();
let nextId = 1;
const cleanName = s => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 16) || 'Fahrer';

// ================= VERKEHR SERVERSEITIG =================
// Alle im Raum sehen denselben Verkehr. Portiert aus docs/index.html (vehAI, spawn, …) – bei Änderungen dort hier mitziehen.
const LANE_X = [-3.75, 0, 3.75], CH = 200;
const VT = { truck: { len: 16.5, w: 2.55 }, camper: { len: 7.2, w: 2.3 }, sprinter: { len: 6, w: 2.0 }, car: { len: 4.6, w: 1.85 } };
const TYPES = ['truck', 'camper', 'sprinter', 'car'], VARIANTS = ['limo', 'kombi', 'sport', 'kompakt', 'suv', 'cabrio', 'business', 'muscle']; // nur hinten anhängen (Index geht an die Clients)
const CARCOL = [0xffffff, 0x111111, 0x9aa0a6, 0x2b4f8c, 0x8c1d1d, 0x3d3d3d, 0xd9d9d9, 0x1f5e3a, 0xc4b59a, 0x6b7f99];
const TRAIL = [0xffffff, 0xdddddd, 0x1d4e89, 0xb22222, 0x2e7d32, 0xf0c000, 0x8a8f96];
const rnd = (a, b) => a + Math.random() * (b - a), pick = a => a[Math.floor(Math.random() * a.length)];
const fin = v => typeof v === 'number' && Number.isFinite(v);
const hash01 = k => { const x = Math.sin(k * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
const restRaw = k => k > 8 && hash01(k * 17.31 + 5.7) < 0.024;
function restAt(k) { if (!restRaw(k)) return false; for (let j = k - 12; j < k; j++) if (restRaw(j)) return false; return true; }
// Schutz: bei riesigen Werten würde k++ nichts mehr ändern → Endlosschleife
function restNear(s) { if (!fin(s) || Math.abs(s) > 1e8) return null; const a = Math.floor((s - 1000) / CH), b = Math.floor((s + 1000) / CH); for (let k = a; k <= b; k++) if (restAt(k)) return k * CH; return null; }
const smo = t => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
const rampOut = u => 7.6 + 27.4 * smo(u / 280), rampIn = u => 35 - 27.4 * smo((u - 540) / 280);
function detourX(u) { if (u < 280) return rampOut(u); if (u < 540) return 35 + 2.5 * smo((u - 280) / 22) - 2.5 * smo((u - 518) / 22); return rampIn(u); }
function pickType(l) { const r = Math.random(); if (l === 2) return r < .5 ? 'truck' : r < .65 ? 'camper' : r < .78 ? 'sprinter' : 'car'; if (l === 1) return r < .07 ? 'truck' : r < .17 ? 'camper' : r < .35 ? 'sprinter' : 'car'; return r < .12 ? 'sprinter' : 'car'; }
function laneSpeed(t, l) { const r = Math.random(); if (t === 'truck') return 80 + r * 9; if (t === 'camper') return (l === 2 ? 88 : 100) + r * 12; if (t === 'sprinter') return [140, 120, 105][l] + r * 20; return [150, 120, 100][l] + r * [45, 25, 20][l]; }

function makeWorld(cfg) {
  const T = []; let D = [], PC = [], SK = [], OBST = [], idc = 0, panicCd = rnd(70, 140);
  const ctrlAt = S => S != null && (cfg.q != null ? cfg.q === '1' : cfg.c !== false && hash01(S * 0.517 + 3.3) < (cfg.p ?? 10) / 100);
  const ctrlTX = v => { const S = restNear(v.s); if (!ctrlAt(S)) return null; const u = v.s - S; return u >= -10 && u < 830 ? detourX(u) : null; };
  const ctrlLim = v => { const S = restNear(v.s); if (!ctrlAt(S)) return null; const u = v.s - S; if (u < -700 || u > 830) return null; return u < -450 ? 20 : u < 0 ? 14 : u < 260 ? 14 : u < 540 ? 8 : 15; };
  // Stau vor der Vollsperrung: links und Mitte stehen (kein Spurwechsel/Reißverschluss), nur rechts rollt mit ca. 50 km/h
  const ctrlQ = v => { if (v.lane > 1) return false; const S = restNear(v.s); if (!ctrlAt(S)) return false; const u = v.s - S; return u > -900 && u < 0; };
  const ctrlZone = s => { const S = restNear(s); if (!ctrlAt(S)) return false; const u = s - S; return u > -900 && u < 110; };
  const nearD = s => { let n = 1e9; for (const d of D) n = Math.min(n, Math.abs(s - d.s)); return n; };
  function laneFree(l, s, len, margin = 12) {
    for (const o of T) if (o.active && o.lane === l && Math.abs(o.s - s) < (o.len + len) / 2 + margin) return false;
    for (const d of D) if (Math.abs(d.x - LANE_X[l]) < 2.2 && Math.abs(d.s - s) < (4.6 + len) / 2 + margin) return false;
    for (const d of PC) if (Math.abs(d.x - LANE_X[l]) < 2.2 && Math.abs(d.s - s) < (4.6 + len) / 2 + margin) return false; return true;
  }
  const obstIn = (l, s, ahead) => OBST.find(o => o.s > s - 3 && o.s - s < ahead && Math.abs(o.x - LANE_X[l]) < 1.6);
  function laneSafe(l, v) {
    if (!laneFree(l, v.s, v.len, 10) || obstIn(l, v.s, 170)) return false; if (l < 2 && ctrlZone(v.s)) return false;
    for (const o of T) if (o.active && o !== v && o.lane === l && o.s < v.s && v.s - o.s < 70 && o.v > v.v + 2) return false;
    for (const d of D) if (Math.abs(d.x - LANE_X[l]) < 2.2 && d.s < v.s && v.s - d.s < 70 && d.v > v.v + 2) return false; return true;
  }
  function zipSafe(l, v, end) {
    if (!end) return laneSafe(l, v); if (!laneFree(l, v.s, v.len, 3)) return false;
    for (const o of T) if (o.active && o !== v && o.lane === l && o.s < v.s && v.s - o.s < (o.len + v.len) / 2 + 4 + Math.max(0, o.v - v.v) * 1.6) return false;
    for (const d of D) if (Math.abs(d.x - LANE_X[l]) < 2.2 && d.s < v.s && v.s - d.s < 7 + Math.max(0, d.v - v.v) * 1.6) return false; return true;
  }
  function behindIn(l, s) { let b = null; for (const o of T) if (o.active && o.lane === l && o.s < s && (!b || o.s > b.s)) b = o; return b; }
  function setVehicle(v, type, lane, s, spd) {
    for (const k in v) delete v[k];
    Object.assign(v, { id: ++idc, type, lane, s, x: LANE_X[lane], v: spd, vt: spd, len: VT[type].len, w: VT[type].w, active: true, pend: null, bl: 0, brk: false, bT2: 0, home: null, zipHold: 0, yieldHold: 0, zipW: 0, wreck: false, panicT: 0, annoy: 0, stur: Math.random() < 0.25, need: 1 + Math.floor(Math.random() * 3),
      col: type === 'camper' ? pick([0x2a5caa, 0x8b3a3a, 0x777777]) : pick(CARCOL), col2: type === 'truck' ? pick(TRAIL) : 0, variant: pick(['limo', 'kombi', 'limo', 'sport', 'limo', 'kombi', 'kompakt', 'kompakt', 'suv', 'suv', 'business', 'cabrio', 'muscle']) });
  }
  function spawn(v) {
    if (!D.length) { v.active = false; return; } const init = !v.id;
    for (let tr = 0; tr < 12; tr++) {
      const b = pick(D), lane = Math.random() < 0.3 ? 0 : Math.random() < 0.5 ? 1 : 2, type = pickType(lane), spd = laneSpeed(type, lane) / 3.6; let s;
      if (init) s = b.s + rnd(-350, 1000); else if (spd > b.v + 3 && Math.random() < 0.55) s = b.s - rnd(260, 420); else s = b.s + rnd(550, 950);
      if (D.some(d => Math.abs(s - d.s) < 60) || !laneFree(lane, s, VT[type].len, 25)) continue; setVehicle(v, type, lane, s, spd); return;
    }
    v.active = false;
  }
  function roadObst() {
    const L = [];
    for (const d of D) { const c = d.cs; if (!c || typeof c !== 'object') continue;
      if (c.tri === 2 && fin(c.triS) && fin(c.triX)) L.push({ s: c.triS, x: c.triX, v: 0, w: 0.6, len: 0.5 });
      if (Array.isArray(c.cp)) for (const k of c.cp.slice(0, 8)) if (Array.isArray(k) && fin(k[0]) && fin(k[1])) L.push({ s: k[0], x: k[1], v: 0, w: k[3] === 'z' && !k[2] ? Math.max(0.5, Math.abs(Math.cos((k[4] | 0) * Math.PI / 4)) * 2.1) : 0.5, len: k[3] === 'z' && !k[2] ? Math.max(0.5, Math.abs(Math.sin((k[4] | 0) * Math.PI / 4)) * 2.0) : 0.5 }); } // Bauzaun 2 m, drehbar (k[4] = Achtel-Drehung)
    const seen = new Set();
    for (const d of D) { const S = restNear(d.s + 400); if (!ctrlAt(S) || seen.has(S)) continue; seen.add(S);
      for (const [l, u0] of [[0, -240], [1, -120]]) for (let u = u0; u <= 105; u += 20) L.push({ s: S + u, x: LANE_X[l], v: 0, w: 0.6, len: 0.6 }); }
    return L;
  }
  function vehAI(v, dt) {
    if (v.wreck) { v.v = 0; v.brk = false; v.bl = 2; v.wT = (v.wT || 0) + dt; if (v.wT > 5) { v.lane = 3; v.x += (7.6 - v.x) * Math.min(1, dt * 0.6); } if (v.wT > 45 && nearD(v.s) > 150) spawn(v); return; }
    let gap = 1e9, lv = 0, isP = false;
    // ein Auto, das gerade in meine Spur einschert (Spur schon gewechselt, seitlich noch unterwegs), zählt sofort als Vordermann
    const see = (o, w, len, p) => { if (o === v || o.s <= v.s || (!(v.cd && o.cd) && Math.abs(o.x - v.x) >= (w + v.w) / 2 + 0.3 && !(o.lane === v.lane && Math.abs(o.x - LANE_X[v.lane]) < 3.5))) return; const d = o.s - v.s - (len + v.len) / 2; if (d < gap) { gap = d; lv = o.v; isP = p; } };
    if (!(v.ghost > 0)) { for (const o of T) if (o.active) see(o, o.w, o.len, false); for (const o of OBST) see(o, o.w, o.len, false); }
    for (const d of D) see(d, 1.85, 6, true);
    for (const d of PC) see(d, 1.85, 4.6, false);
    let target = v.vt;
    { const safe = v.v * 1.1 + 6; if (gap < safe) target = Math.min(target, lv - (safe - gap) * 0.3); }
    if (v.panicT > 0) { v.panicT -= dt; target = Math.min(target, v.panicMin); }
    const cq = ctrlQ(v), ob = obstIn(v.lane, v.s + v.len / 2, 160); v.zipL = null; if (cq) { v.pend = null; v.home = null; v.bT2 = 0; }
    if (ob && v.pend == null && !cq) {
      const cand = [v.lane - 1, v.lane + 1].filter(l => l >= 0 && l <= 2 && !obstIn(l, ob.s - 25, 50));
      if (cand.length) { const l = cand[0]; v.zipL = l; v.bdir = l < v.lane ? -1 : 1;
        if (v.zipHold > 0) { v.zipHold -= dt; v.zipL = null; }
        else if (zipSafe(l, v, ob.s - v.s < 45)) { if (v.home == null) v.home = v.lane; v.lane = l; v.bT2 = 1.2; v.zipL = null; v.lcCd = 4; v.zipW = 0; const o = behindIn(l, v.s); if (o) o.yieldCd = 2.5; } // kurz danach lässt er den Nächsten rein (Reißverschluss)
        else if (v.v < 0.6) { v.zipW = (v.zipW || 0) + dt; if (v.zipW > 1) { v.zipW = 0; let o = null, od = 13; for (const q of T) if (q.active && q !== v && q.lane === l && Math.abs(q.s - v.s) < od) { od = Math.abs(q.s - v.s); o = q; }
          if (!o || o.s < v.s - (o.len + v.len) / 2 - 0.5) { if (o) o.yieldHold = 3; if (v.home == null) v.home = v.lane; v.lane = l; v.bT2 = 1.2; v.zipL = null; v.lcCd = 4; }
          else { v.zipHold = 3; o.yieldCd = 2; } } } else v.zipW = 0; }
      if (v.bT2 > 0) v.bT2 -= dt; v.bl = v.zipL != null || v.bT2 > 0 ? v.bdir : 0;
    }
    if (v.yieldCd > 0) v.yieldCd -= dt; else for (const m of T) { if (!m.active || m === v || m.zipL !== v.lane) continue; const d = m.s - v.s; if (d > -2 && d < 45) { target = Math.min(target, Math.max(0, m.v - 1 + (d - 14) * 0.5)); break; } }
    if (v.yieldHold > 0) { v.yieldHold -= dt; target = 0; }
    { const cl = ctrlLim(v); if (cl != null) target = Math.min(target, cl); }
    // Blaulicht: niemand überholt den Einsatzwagen, und wer vor ihm in der Spur fährt, macht nach rechts Platz
    for (const c of PC) { if (!c.blue) continue; const ds = c.s - v.s;
      if (ds > -4 && ds < 45 && Math.abs(c.x - v.x) < 6) target = Math.min(target, Math.max(0, c.v - 1));
      if (ds < 0 && ds > -80 && Math.abs(c.x - v.x) < 2.4 && v.pend == null && !cq && !ob && v.type !== 'truck' && v.lane < 2 && laneSafe(v.lane + 1, v)) { v.pend = v.lane + 1; v.bT = 0.5; v.bdir = 1; } }
    // Heck-Warnleuchten: wer dahinter in derselben Spur fährt, geht vom Gas, bremst und wechselt wenn möglich die Spur
    if (!v.wreck) for (const d of D) { if (!d.rw) continue; const ds = d.s - v.s; if (ds <= 0 || ds > 550 || Math.abs(d.x - v.x) > 2.4) continue;
      target = Math.min(target, 3 + ds * 0.045); // kräftig: 300 m dahinter ~60 km/h, 100 m ~27 km/h
      if (v.pend == null && !cq && v.type !== 'truck' && ds < 250) { const l = v.lane > 0 && laneSafe(v.lane - 1, v) ? v.lane - 1 : v.lane < 2 && laneSafe(v.lane + 1, v) ? v.lane + 1 : null; if (l != null) { v.pend = l; v.bT = 0.8; v.bdir = l < v.lane ? -1 : 1; } } }
    v.brk = target < v.v - 0.6;
    if (v.type !== 'truck' && !ob && !cq) {
      v.lcCd = (v.lcCd ?? rnd(2, 6)) - dt; if (v.bT2 > 0) v.bT2 -= dt;
      if (v.pend != null) { v.bT -= dt; if (v.bT <= 0) { if (laneSafe(v.pend, v)) { v.lane = v.pend; v.bT2 = 1.2; } v.pend = null; v.lcCd = 5; } }
      else if (v.lcCd <= 0) { v.lcCd = 2.5;
        const stuck = gap < 30 && lv < 4;
        if (v.lane > 0 && gap < Math.max(v.v * 2.2, 30) && lv < v.vt - 3 && laneSafe(v.lane - 1, v)) { v.pend = v.lane - 1; v.bT = stuck ? 1 : 1.8; v.bdir = -1; }
        else if (v.lane < 2 && (stuck || (!v.stur && gap > 90 && Math.random() < 0.25)) && laneSafe(v.lane + 1, v)) { v.pend = v.lane + 1; v.bT = stuck ? 1 : 1.8; v.bdir = 1; }
        if (stuck) v.lcCd = 1; }
      v.bl = v.pend != null || v.bT2 > 0 ? v.bdir : 0;
    }
    if (v.home != null && !ob && !cq) { if (v.lane === v.home || v.home < 0 || v.home > 2) v.home = null;
      else if (!obstIn(v.home, v.s - v.len - 12, 80)) { v.hT = (v.hT ?? 1.6) - dt; v.bl = v.home < v.lane ? -1 : 1;
        if (v.hT <= 0) { if (laneSafe(v.home, v)) { v.lane = v.home; v.home = null; v.bT2 = 1.2; v.bdir = v.bl; v.pend = null; v.lcCd = 5; } v.hT = 1.2; } } }
    if (target > v.v) v.v += Math.min(2.4 * dt, target - v.v); else v.v -= Math.min((v.panicT > 0 ? 7 : 9) * dt, v.v - target); v.v = Math.max(0, v.v);
    v.s += v.v * dt; const ctx = ctrlTX(v); v.cd = ctx != null;
    if (v.ghost > 0) v.ghost -= dt;
    if (v.cd && v.v < 0.5 && !isP) { v.cdSt = (v.cdSt || 0) + dt; if (v.cdSt > 5 && !(v.ghost > 0)) v.ghost = 4; if (v.cdSt > 15 && nearD(v.s) > 80) { v.cdSt = 0; spawn(v); return; } } else v.cdSt = 0;
    if (ctx != null) { v.lane = 2; v.home = null; v.pend = null; v.x += (ctx - v.x) * Math.min(1, dt * 3); } else v.x += (LANE_X[v.lane] - v.x) * Math.min(1, dt * 1.2);
  }
  function wreck(o) { o.v = 0; o.vt = 0; o.wreck = true; o.bl = 2; o.pend = null; }
  function collide() {
    const L = T.filter(v => v.active);
    for (let i = 0; i < L.length; i++) { const a = L[i]; for (let j = i + 1; j < L.length; j++) { const b = L[j]; const ds = b.s - a.s; if (Math.abs(ds) > 12) continue;
      const os = (a.len + b.len) / 2 - Math.abs(ds), ox = (a.w + b.w) / 2 - Math.abs(b.x - a.x); if (os <= 0 || ox <= 0) continue;
      const back = ds > 0 ? a : b, front = ds > 0 ? b : a, rel = back.v - front.v;
      if (os / (a.len + b.len) < ox / (a.w + b.w)) { if (!back.wreck) back.s = front.s - (a.len + b.len) / 2 - 0.05;
        // an Sperrungen (Pylonen, Dreiecke) kein Totalschaden – dort wird nur gebremst/geschoben, sonst landen alle als Wrack auf dem Standstreifen
        if (rel > 7 && ctrlLim(back) == null && ctrlLim(front) == null && !OBST.some(q => Math.abs(q.s - back.s) < 250)) { if (!back.wreck) wreck(back); if (!front.wreck) wreck(front); }
        else { const m = (back.v + front.v) / 2; if (!back.wreck) back.v = m - 0.5; if (!front.wreck) front.v = m + 0.5; } }
      else { const sg = Math.sign(b.x - a.x) || 1; if (!a.wreck) a.x -= sg * ox / 2; if (!b.wreck) b.x += sg * ox / 2;
        for (const o of [a, b]) if (Number.isFinite(o.x)) o.x = Math.max(-6.3 + o.w / 2 + 0.1, Math.min(9.3 - o.w / 2 - 0.1, o.x)); } } } // nie über die Leitplanke
    // Polizeiautos sind fest: ein Verkehrsauto, das in einem steckt, bleibt dahinter bzw. wird seitlich weggeschoben
    for (const c of PC) for (const v of L) { if (v.wreck) continue; const ds = v.s - c.s, os = (v.len + 4.6) / 2 - Math.abs(ds), ox = (v.w + 1.85) / 2 - Math.abs(v.x - c.x); if (os <= 0 || ox <= 0) continue;
      const side = os / (v.len + 4.6) >= ox / (v.w + 1.85);
      if (!side && ds < 0) { v.s = c.s - (v.len + 4.6) / 2 - 0.05; v.v = Math.min(v.v, c.v); }
      else if (side) { const sg = Math.sign(v.x - c.x) || 1; v.x = Math.max(-6.3 + v.w / 2 + 0.1, Math.min(9.3 - v.w / 2 - 0.1, v.x + sg * ox)); } }
  }
  return {
    step(dt, drivers) {
      D = drivers.filter(d => !d.pol && !d.spk); PC = drivers.filter(d => d.pol); SK = drivers.filter(d => d.spk); if (!D.length) { T.length = 0; return; }
      if (!T.length) for (let i = 0; i < 42; i++) { const v = { active: false }; T.push(v); spawn(v); }
      panicCd -= dt; if (panicCd <= 0) { panicCd = rnd(80, 160); const d = pick(D);
        const c = T.filter(v => v.active && !v.wreck && v.s - d.s > 60 && v.s - d.s < 150); if (c.length) { const v = pick(c); v.panicT = rnd(1.8, 3); v.panicMin = v.v * rnd(0.35, 0.55); } }
      OBST = roadObst();
      // Nagelgurt: der normale Verkehr fährt bewusst einfach darüber (kein Stau davor) – ausweichen muss nur der verfolgte Spieler
      for (const v of T) { if (!v.active) { spawn(v); continue; } vehAI(v, dt);
        let near = 1e9; for (const d of D) near = Math.min(near, Math.abs(v.s - d.s) + (v.s < d.s && v.v < d.v ? 700 : 0)); if (near > 1150) spawn(v); }
      collide();
    },
    list: () => T.filter(v => v.active).map(v => [v.id, TYPES.indexOf(v.type), v.lane, +v.s.toFixed(1), +v.x.toFixed(2), +v.v.toFixed(2), v.col, VARIANTS.indexOf(v.variant), v.col2 || 0, v.bl || 0, v.brk ? 1 : 0]),
    nudge(id) { const v = T.find(o => o.active && o.id === id); if (!v) return; const now = Date.now(); if (now - (v.lastNudge || 0) < 350) return; v.lastNudge = now; v.annoy = (v.annoy || 0) + 1;
      if (v.stur) return; if (v.annoy >= v.need && v.lane < 2 && v.pend == null && laneFree(v.lane + 1, v.s, v.len)) { v.pend = v.lane + 1; v.bT = 0.8; v.bdir = 1; v.annoy = 0; } },
    wreck(id) { const v = T.find(o => o.active && o.id === id); if (v && !v.wreck) wreck(v); },
    clearNear(s) { for (const v of T) if (v.active && Math.abs(v.s - s) < 90) spawn(v); }
  };
}
// Fahrer eines Raums (aus ihren Statusmeldungen, kurz hochgerechnet)
function roomDrivers(r, now) {
  const D = [];
  for (const p of r.players.values()) { const st = p.st; if (p.mode !== 'drive' || !st || now - st.t > 4000) continue;
    const k = Math.min(0.5, (now - st.t) / 1000);
    D.push({ s: st.s + st.v * k, x: st.x, v: st.v, cs: st.cs, rw: st.rw === 1 });
    for (const q of st.pc || []) D.push({ s: q.s + q.v * k, x: q.x, v: q.v, blue: q.blue, pol: 1 });
    if (st.sk) D.push({ s: st.sk.s, free: st.sk.free, spk: 1 }); }
  return D;
}
let simTick = 0, simLast = Date.now(), simMax = 0;
// Fehler protokollieren statt den Prozess sterben/hängen zu lassen; alle 10 min ein Lebenszeichen ins Render-Log
process.on('uncaughtException', e => console.error('uncaught', e && e.stack));
process.on('unhandledRejection', e => console.error('unhandled', e));
setInterval(() => { let n = 0; for (const r of rooms.values()) n += r.players.size;
  console.log(`[ok] Räume ${rooms.size}, Spieler ${n}, Verbindungen ${wss.clients.size}, max Tick ${simMax} ms, RAM ${Math.round(process.memoryUsage().rss / 1e6)} MB`); simMax = 0; }, 600000);
setInterval(() => {
  const now = Date.now(), dt = Math.min(0.1, (now - simLast) / 1000); simLast = now; simTick++;
  const t0 = Date.now(); setImmediate(() => { simMax = Math.max(simMax, Date.now() - t0); });
  for (const r of rooms.values()) { if (!r.world) continue;
    try { r.world.step(dt, roomDrivers(r, now)); if (simTick % 2 === 0) bc(r, { t: 'traffic', l: r.world.list() }); }
    catch (e) { console.error('traffic error', e && e.message); r.world = makeWorld(r.cfg); } }
}, 50);
const cleanCfg = c => (c && typeof c === 'object') ? { c: c.c !== false, p: fin(c.p) ? Math.max(0, Math.min(100, c.p)) : 10, q: c.q === '1' || c.q === '0' ? c.q : null } : { c: true, p: 10, q: null };

const list = r =>[...r.players.values()].map(p => ({ id: p.id, name: p.name, mode: p.mode, ride: p.ride, seat: p.seat }));
// Langsame/hängende Empfänger: nichts mehr nachschieben (sonst wächst der Speicher bis zum Absturz), bei Dauerstau trennen
function bc(r, obj, except) {
  const s = JSON.stringify(obj);
  for (const p of r.players.values()) { if (p === except || p.ws.readyState !== 1) continue;
    const b = p.ws.bufferedAmount; if (b > 8e6) { p.ws.terminate(); continue; } if (b > 1e6) continue;
    try { p.ws.send(s); } catch {} }
}
const sendPlayers = r => bc(r, { t: 'players', list: list(r), host: r.host });
function kickRiders(r, driverId) {
  for (const p of r.players.values()) if (p.ride === driverId) { p.mode = 'choose'; p.ride = null; p.seat = 0; }
}

wss.on('connection', (ws, req) => {
  let me = null, room = null;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (wss.clients.size > MAX_CONN || (perIp.get(ip) || 0) >= MAX_PER_IP) { ws.close(1013, 'busy'); return; }
  // fremde Webseiten dürfen sich nicht verbinden (eigene Seite, GitHub Pages und lokal bleiben erlaubt; ohne Origin = kein Browser)
  { const o = String(req.headers.origin || ''); let h = ''; try { h = o ? new URL(o).hostname : ''; } catch {}
    const own = String(req.headers.host || '').split(':')[0];
    if (o && h !== own && !h.endsWith('.github.io') && h !== 'localhost' && h !== '127.0.0.1') { ws.close(1008, 'origin'); return; } }
  perIp.set(ip, (perIp.get(ip) || 0) + 1);
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', () => {});
  // Nachrichten-Bremse: normal ~20–40/s; Spitzen werden verworfen, Dauerflut trennt
  // + Datenmengen-Bremse: normal ~6–10 KB/s und < 1 KB je Nachricht; erlaubt 100 KB/s (Spitze 300 KB), damit niemand
  //   mit großen Nachrichten (die an alle im Raum weitergehen) die Leitung des Servers verstopft
  let tok = 200, last = Date.now(), over = 0, overT = Date.now(), tokB = 300000;

  ws.on('message', raw => {
    const now = Date.now(); tok = Math.min(200, tok + (now - last) * 0.12); tokB = Math.min(300000, tokB + (now - last) * 100); last = now;
    if (now - overT > 10000) { over = 0; overT = now; }
    const len = raw && raw.length || 0;
    if (tok < 1 || len > tokB) { if (++over > 500) ws.terminate(); return; }
    tok--; tokB -= len;
    let m; try { m = JSON.parse(raw); } catch { return; }
    // Nachrichten, die an den ganzen Raum gehen, dürfen nicht riesig sein (normal < 1 KB)
    if (len > 8192 && m && (m.t === 'st' || m.t === 'crash' || m.t === 'ph' || m.t === 'honk')) return;
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string') return;
    try { handle(m); } catch (e) { console.error('msg error', e && e.message); }
  });
  function handle(m) {
    if (m.t === 'join') {
      if (room) return;
      const code = String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (code.length < 4) return;
      room = rooms.get(code);
      if (!room) { if (rooms.size >= MAX_ROOMS) { ws.send(JSON.stringify({ t: 'full' })); room = null; return; } const cfg = cleanCfg(m.cfg); room = { code, players: new Map(), host: null, cfg, world: makeWorld(cfg) }; rooms.set(code, room); }
      if (room.players.size >= 12) { ws.send(JSON.stringify({ t: 'full' })); room = null; return; }
      me = { id: nextId++, name: cleanName(m.name), ws, mode: 'choose', ride: null, seat: 0 };
      room.players.set(me.id, me);
      if (!room.host) room.host = me.id;
      ws.send(JSON.stringify({ t: 'welcome', id: me.id, host: room.host, room: code, srvT: 1, cfg: room.cfg }));
      sendPlayers(room);
      return;
    }
    if (!room) return;
    m.from = me.id;
    switch (m.t) {
      case 'seat': {
        if (m.mode === 'ride') {
          const d = room.players.get(m.ride);
          if (!d || d.mode !== 'drive' || d === me) return;
          const used = new Set([...room.players.values()].filter(p => p.ride === d.id).map(p => p.seat));
          let seat = 0;
          for (let s = 1; s <= 3; s++) if (!used.has(s)) { seat = s; break; }
          if (!seat) { ws.send(JSON.stringify({ t: 'seatFull' })); return; }
          if (me.mode === 'drive') kickRiders(room, me.id);
          me.mode = 'ride'; me.ride = d.id; me.seat = seat;
        } else { me.mode = 'drive'; me.ride = null; me.seat = 0; }
        sendPlayers(room);
        break;
      }
      case 'carAct': {
        // nur Mitfahrer dürfen am Auto ihres eigenen Fahrers etwas bedienen
        const d = room.players.get(m.to);
        if (d && d.mode === 'drive' && me.ride === d.id && d.ws.readyState === 1) d.ws.send(JSON.stringify(m));
        break;
      }
      case 'traffic':
        break; // Verkehr kommt jetzt vom Server – Clients dürfen keinen eigenen schicken
      case 'tclr':
        // nur den Verkehr rund um die eigene Position räumen (nicht irgendwo bei anderen)
        if (me.mode === 'drive' && fin(m.s) && me.st && Math.abs(m.s - me.st.s) < 300) room.world.clearNear(m.s);
        break;
      case 'st':
        // ungültige Positionen/Autos werden gar nicht erst weitergeleitet; Name kommt vom Server (kein Fälschen)
        if (!(fin(m.s) && fin(m.x) && fin(m.v) && Math.abs(m.s) < 1e8 && Math.abs(m.x) < 500 && Math.abs(m.v) < 200)) return;
        if (!Array.isArray(m.car) || m.car.length > 8 || !m.car.every(x => typeof x === 'string' || fin(x))) return;
        if (m.yaw != null && !fin(m.yaw)) return;
        m.n = me.name;
        // Polizeiautos in der Nähe des Spielers (max. 5, streng geprüft): der Verkehr weicht ihnen aus und fährt nicht durch sie durch
        const pc = Array.isArray(m.pc) ? m.pc.slice(0, 5).filter(q => Array.isArray(q) && q.length === 4 && q.every(fin) && Math.abs(q[0] - m.s) < 2500 && Math.abs(q[1]) < 12 && q[2] >= 0 && q[2] < 120).map(q => ({ s: q[0], x: q[1], v: q[2], blue: q[3] ? 1 : 0, pol: 1 })) : [];
        // Nagelgurt [s, freie Spur 0–2]: der Verkehr behandelt die beiden gesperrten Spuren wie ein Hindernis
        const sk = Array.isArray(m.sk) && m.sk.length === 2 && fin(m.sk[0]) && Math.abs(m.sk[0] - m.s) < 3000 && [0, 1, 2].includes(m.sk[1]) ? { s: m.sk[0], free: m.sk[1] } : null;
        delete m.pc; delete m.sk;
        // geprüfte Kurzform an die anderen Spieler weitergeben, damit sie die Verfolgung sehen
        if (pc.length) m.pc = pc.map(q => [Math.round(q.s * 10) / 10, Math.round(q.x * 100) / 100, Math.round(q.v * 10) / 10, q.blue]);
        if (sk) m.sk = [Math.round(sk.s * 10) / 10, sk.free];
        m.rw = m.rw === 1 ? 1 : 0; // Heck-Warnleuchten an
        me.st = { s: m.s, x: m.x, v: m.v, cs: m.cs, pc, sk, rw: m.rw, t: Date.now() };
        bc(room, m, me);
        break;
      case 'crash':
        if (fin(m.nudge)) room.world.nudge(m.nudge);
        if (fin(m.wreck)) room.world.wreck(m.wreck);
        // Auto-bezogene Ereignisse gelten immer für das Auto, in dem der Absender wirklich sitzt
        if ('car' in m) m.car = me.mode === 'ride' ? me.ride : me.id;
        if ('n' in m) m.n = me.name;
        bc(room, m, me);
        break;
      case 'honk': case 'ph':
        bc(room, m, me);
        break;
    }
  }

  ws.on('close', () => {
    const n = (perIp.get(ip) || 1) - 1; if (n > 0) perIp.set(ip, n); else perIp.delete(ip);
    if (!room || !me) return;
    room.players.delete(me.id);
    kickRiders(room, me.id);
    if (room.host === me.id) room.host = room.players.size ? room.players.keys().next().value : null;
    if (!room.players.size) rooms.delete(room.code); else sendPlayers(room);
  });
});

setInterval(() => {
  for (const c of wss.clients) {
    if (!c.isAlive) { c.terminate(); continue; }
    c.isAlive = false; try { c.ping(); } catch { c.terminate(); }
  }
}, 30000);

srv.listen(PORT, () => console.log('Autobahn Tour Server auf Port ' + PORT));
