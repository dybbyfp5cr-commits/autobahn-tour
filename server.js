// Autobahn Tour – Multiplayer-Server (Räume, Sitzplätze, Weiterleitung)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const INDEX = path.join(__dirname, 'docs', 'index.html');

const srv = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url.startsWith('/health')) { res.end('ok'); return; }
  fs.readFile(INDEX, (e, d) => {
    if (e) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(d);
  });
});

const wss = new WebSocketServer({ server: srv, maxPayload: 64 * 1024 });
const rooms = new Map();
let nextId = 1;

const list = r => [...r.players.values()].map(p => ({ id: p.id, name: p.name, mode: p.mode, ride: p.ride, seat: p.seat }));
function bc(r, obj, except) {
  const s = JSON.stringify(obj);
  for (const p of r.players.values()) if (p !== except && p.ws.readyState === 1) p.ws.send(s);
}
const sendPlayers = r => bc(r, { t: 'players', list: list(r), host: r.host });
function kickRiders(r, driverId) {
  for (const p of r.players.values()) if (p.ride === driverId) { p.mode = 'choose'; p.ride = null; p.seat = 0; }
}

wss.on('connection', ws => {
  let me = null, room = null;
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'join') {
      if (room) return;
      const code = String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (code.length < 4) return;
      room = rooms.get(code);
      if (!room) { room = { code, players: new Map(), host: null }; rooms.set(code, room); }
      if (room.players.size >= 12) { ws.send(JSON.stringify({ t: 'full' })); room = null; return; }
      me = { id: nextId++, name: String(m.name || 'Fahrer').slice(0, 16), ws, mode: 'choose', ride: null, seat: 0 };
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
        const d = room.players.get(m.to);
        if (d && d.ws.readyState === 1) d.ws.send(JSON.stringify(m));
        break;
      }
      case 'traffic':
        if (room.host === me.id) bc(room, m, me);
        break;
      case 'st': case 'crash': case 'honk': case 'ph':
        bc(room, m, me);
        break;
    }
  });

  ws.on('close', () => {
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
