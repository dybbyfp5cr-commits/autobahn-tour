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
  fs.readFile(INDEX, (e, d) => {
    if (e) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : d);
  });
});

// Limits gegen Überlastung: Nachrichtengröße, Verbindungen gesamt/pro IP, Anzahl Räume
const MAX_CONN = 400, MAX_PER_IP = 10, MAX_ROOMS = 300;
const wss = new WebSocketServer({ server: srv, maxPayload: 32 * 1024 });
const rooms = new Map();
const perIp = new Map();
let nextId = 1;
const cleanName = s => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 16) || 'Fahrer';

const list = r => [...r.players.values()].map(p => ({ id: p.id, name: p.name, mode: p.mode, ride: p.ride, seat: p.seat }));
function bc(r, obj, except) {
  const s = JSON.stringify(obj);
  for (const p of r.players.values()) if (p !== except && p.ws.readyState === 1) p.ws.send(s);
}
const sendPlayers = r => bc(r, { t: 'players', list: list(r), host: r.host });
function kickRiders(r, driverId) {
  for (const p of r.players.values()) if (p.ride === driverId) { p.mode = 'choose'; p.ride = null; p.seat = 0; }
}

wss.on('connection', (ws, req) => {
  let me = null, room = null;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (wss.clients.size > MAX_CONN || (perIp.get(ip) || 0) >= MAX_PER_IP) { ws.close(1013, 'busy'); return; }
  perIp.set(ip, (perIp.get(ip) || 0) + 1);
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', () => {});
  // Nachrichten-Bremse: normal ~20–40/s; Spitzen werden verworfen, Dauerflut trennt
  let tok = 200, last = Date.now(), over = 0, overT = Date.now();

  ws.on('message', raw => {
    const now = Date.now(); tok = Math.min(200, tok + (now - last) * 0.12); last = now;
    if (now - overT > 10000) { over = 0; overT = now; }
    if (tok < 1) { if (++over > 500) ws.terminate(); return; }
    tok--;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string') return;
    try { handle(m); } catch (e) { console.error('msg error', e && e.message); }
  });
  function handle(m) {
    if (m.t === 'join') {
      if (room) return;
      const code = String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (code.length < 4) return;
      room = rooms.get(code);
      if (!room) { if (rooms.size >= MAX_ROOMS) { ws.send(JSON.stringify({ t: 'full' })); room = null; return; } room = { code, players: new Map(), host: null }; rooms.set(code, room); }
      if (room.players.size >= 12) { ws.send(JSON.stringify({ t: 'full' })); room = null; return; }
      me = { id: nextId++, name: cleanName(m.name), ws, mode: 'choose', ride: null, seat: 0 };
      room.players.set(me.id, me);
      if (!room.host) room.host = me.id;
      ws.send(JSON.stringify({ t: 'welcome', id: me.id, host: room.host, room: code }));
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
        if (room.host === me.id) bc(room, m, me);
        break;
      case 'st': case 'crash': case 'honk': case 'ph':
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
    c.isAlive = false; c.ping();
  }
}, 30000);

srv.listen(PORT, () => console.log('Autobahn Tour Server auf Port ' + PORT));
