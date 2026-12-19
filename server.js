'use strict';

/**
 * PC版(自宅のPCなどでサーバーを動かす場合)。
 * 交通整理のロジックは core/room.js にあり、ここはHTTPとファイル保存の入れ物だけ。
 * クラウド版(Cloudflare Workers)は worker/index.js。
 */

// Node 18 では crypto がグローバルに無いので補う(共通ロジックが crypto.randomUUID を使う)
if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;

const path = require('path');
const fs = require('fs');
const express = require('express');
require('dotenv').config();
const { JamRoom } = require('./core/room.js');

const PORT = Number(process.env.PORT || 8888);
const POLL_MS = Number(process.env.POLL_INTERVAL_MS || 5000);

const DATA_DIR = process.env.JAM_DATA_DIR || path.join(__dirname, 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'tokens.json');
const GUESTS_FILE = path.join(DATA_DIR, 'guests.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

// ---------------------------------------------------------------------------
// 保存(以前のバージョンと同じファイル形式なので、ログイン情報はそのまま引き継がれる)
// ---------------------------------------------------------------------------

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function persistToDisk(room) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(room.tokens, null, 2));
  fs.writeFileSync(GUESTS_FILE, JSON.stringify(room.guests, null, 2));
  const fb = room.fallback;
  const settings = fb ? { fallbackPlaylistId: fb.id, fallbackPointer: fb.pointer } : {};
  // Spotifyに止められている間に再起動しても、すぐ呼び直さないように残しておく
  if (room.rateLimitedUntil > Date.now()) settings.rateLimitedUntil = room.rateLimitedUntil;
  fs.writeFileSync(STATE_FILE, JSON.stringify(settings, null, 2));
}

// ---------------------------------------------------------------------------
// SSE(状態のライブ配信)
// ---------------------------------------------------------------------------

const sseClients = new Set();

function broadcast() {
  if (!sseClients.size) return;
  const data = `data: ${JSON.stringify(room.stateJson())}\n\n`;
  for (const res of sseClients) res.write(data);
}

const room = new JamRoom({
  clientId: process.env.SPOTIFY_CLIENT_ID,
  clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
  fixedRedirectUri: process.env.SPOTIFY_REDIRECT_URI,
  accessCode: process.env.ACCESS_CODE,
  hostCode: process.env.HOST_CODE,
  accountsBase: process.env.SPOTIFY_ACCOUNTS_BASE, // テスト用(通常は未設定)
  apiBase: process.env.SPOTIFY_API_BASE, // テスト用(通常は未設定)
  onChange: broadcast,
  onPersist: () => persistToDisk(room),
  schedulePoll: (ms) => setTimeout(() => room.pollTick(), ms),
});

room.restore({
  tokens: readJson(TOKEN_FILE),
  guests: readJson(GUESTS_FILE) || {},
  settings: readJson(STATE_FILE) || {},
});

// ---------------------------------------------------------------------------
// HTTP サーバー
// ---------------------------------------------------------------------------

const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function originOf(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

function accessCodeOf(req) {
  return req.get('x-access-code') || req.query.code || '';
}

function hostCodeOf(req) {
  return req.get('x-host-code') || req.query.hostCode || '';
}

app.get('/api/events', (req, res) => {
  if (!room.checkAccess(accessCodeOf(req), hostCodeOf(req))) {
    return res.status(401).json({ error: '合言葉が違います', needCode: true });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(`data: ${JSON.stringify(room.stateJson())}\n\n`);
  sseClients.add(res);
  const cid = req.query.clientId ? String(req.query.clientId).slice(0, 100) : null;
  room.streamOpened(cid);
  req.on('close', () => {
    sseClients.delete(res);
    room.streamClosed(cid);
  });
});

// ホスト画面(同じ画面のホスト用の表示)
app.get(['/host', '/host/'], (req, res) => res.redirect('/#host'));

app.all(['/login', '/callback', '/api/*'], async (req, res) => {
  const r = await room.handle({
    method: req.method,
    path: req.path,
    query: req.query,
    body: req.body,
    origin: originOf(req),
    code: accessCodeOf(req),
    hostCode: hostCodeOf(req),
  });
  if (r.redirect) return res.redirect(r.status || 302, r.redirect);
  if (r.html !== undefined) return res.status(r.status).type('html').send(r.html);
  return res.status(r.status).json(r.json);
});

// ---------------------------------------------------------------------------

if (require.main === module) {
  setInterval(() => room.pollTick(), POLL_MS);
  room.pollTick();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Jam Queue Manager: http://127.0.0.1:${PORT}`);
    console.log(`スマホからは http://<このPCのLAN IP>:${PORT} でアクセスしてください`);
  });
}

module.exports = { app, room };
