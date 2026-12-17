# Autobahn Tour

Multiplayer-Autobahn im Browser (Three.js + Node/WebSocket).

- `docs/index.html` – das komplette Spiel (läuft auch offline per Doppelklick)
- `server.js` – Raum- und Multiplayer-Server (liefert auch das Spiel aus)
- `render.yaml` – Konfiguration für Render (kostenloser Web Service)

## Deploy auf Render
1. Repo auf GitHub hochladen.
2. Render → **New → Blueprint** → dieses Repo wählen → **Apply**.
3. Spielen unter `https://<name>.onrender.com` – Invite-Links zeigen automatisch dorthin.

Optional: GitHub Pages (Ordner `/docs`) für schnelleres Laden, dann in `docs/index.html` `SERVER_URL` auf die Render-Adresse setzen.
