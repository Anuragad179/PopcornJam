'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const { MediaManager, TEMP_ROOT } = require('./media');
const { RoomManager } = require('./rooms');

// ---------------------------------------------------------------------------
// 1. CLI Parsing
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const args = argv.slice(2);
  let moviePath = null;
  let port = 4000;
  let pin = null;
  let publicUrl = null;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--port' && args[i + 1]) {
      port = parseInt(args[++i], 10);
    } else if (token.startsWith('--port=')) {
      port = parseInt(token.slice(7), 10);
    } else if (token === '--pin' && args[i + 1]) {
      pin = String(args[++i]).trim();
    } else if (token.startsWith('--pin=')) {
      pin = token.slice(6).trim();
    } else if (token === '--public-url' && args[i + 1]) {
      publicUrl = String(args[++i]).trim().replace(/\/+$/, '');
    } else if (token.startsWith('--public-url=')) {
      publicUrl = token.slice(13).trim().replace(/\/+$/, '');
    } else if (token === '--help' || token === '-h') {
      printUsageAndExit(0);
    } else if (!token.startsWith('-') && !moviePath) {
      moviePath = token;
    }
  }

  if (!moviePath) {
    printUsageAndExit(1, 'Missing movie file path.');
  }
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    printUsageAndExit(1, `Invalid --port value: ${port}`);
  }
  if (pin !== null && !/^\d{4}$/.test(pin)) {
    printUsageAndExit(1, '--pin must be exactly 4 digits (e.g., --pin 1234).');
  }

  return { moviePath, port, pin, publicUrl };
}

function printUsageAndExit(code, errorMsg) {
  if (errorMsg) {
    console.error(`\n[PopcornJam] Error: ${errorMsg}\n`);
  }
  console.log('Usage:');
  console.log('  node server.js "<movieFilePath>" [--port 4000] [--pin 1234] [--public-url https://example.com]\n');
  process.exit(code);
}

// ---------------------------------------------------------------------------
// 2. Cookie & Auth Helpers
// ---------------------------------------------------------------------------
const COOKIE_HOST = 'pj_host';
const COOKIE_GUEST = 'pj_guest';

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function signToken(payload, secret) {
  const mac = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${mac}`;
}

function verifySignedToken(signed, secret) {
  if (!signed || typeof signed !== 'string') return null;
  const dot = signed.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = signed.slice(0, dot);
  const mac = signed.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return payload;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isLoopbackRequest(req) {
  const remote = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '';
  const isLocalAddr =
    remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const hasProxyHeader =
    req.headers['x-forwarded-for'] !== undefined ||
    req.headers['cf-connecting-ip'] !== undefined ||
    req.headers['x-real-ip'] !== undefined;
  return isLocalAddr && !hasProxyHeader;
}

function setCookie(res, name, value, maxAgeSec = 60 * 60 * 12) {
  const cookie = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
  const prev = res.getHeader('Set-Cookie');
  if (!prev) {
    res.setHeader('Set-Cookie', [cookie]);
  } else if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev, cookie]);
  } else {
    res.setHeader('Set-Cookie', [prev, cookie]);
  }
}

function formatDuration(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${m}:${String(rem).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// 3. Main Bootstrap
// ---------------------------------------------------------------------------
async function main() {
  const config = parseArgs(process.argv);

  let media;
  try {
    media = new MediaManager(config.moviePath);
  } catch (err) {
    console.error(`\n[PopcornJam] Startup error: ${err.message}\n`);
    process.exit(1);
  }

  const roomId = crypto.randomBytes(9).toString('base64url'); // 12-char URL-safe token
  const hostSecret = crypto.randomBytes(16).toString('hex');
  const cookieSecret = crypto.randomBytes(24).toString('hex');
  const room = new RoomManager(roomId, media);
  // FFmpeg starts lazily when the Guest connects so early segments are never evicted while idle in Lobby.

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Used for URL/rate-limit awareness ONLY; /host checks raw socket
  app.use(express.json({ limit: '16kb' }));

  const server = http.createServer(app);
  const io = new Server(server, {
    pingInterval: 15000,
    pingTimeout: 20000,
    maxHttpBufferSize: 1e5,
  });
  room.attachIO(io);

  // Rate limiting for PIN attempts (5 attempts per 30s per IP)
  const pinAttempts = new Map();
  const PIN_MAX_ATTEMPTS = 5;
  const PIN_COOLDOWN_MS = 30_000;

  function getClientKey(req) {
    return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  }

  function isHostAuthenticated(req) {
    if (!isLoopbackRequest(req)) return false;
    const cookies = parseCookies(req.headers.cookie);
    const verified = verifySignedToken(cookies[COOKIE_HOST], cookieSecret);
    if (verified && safeEqual(verified, `host:${hostSecret}`)) return true;
    const qKey = req.query && typeof req.query.key === 'string' ? req.query.key : '';
    if (qKey && safeEqual(qKey, hostSecret)) return true;
    return false;
  }

  function getGuestTokenFromRequest(req) {
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies[COOKIE_GUEST];
    const verified = verifySignedToken(raw, cookieSecret);
    if (!verified || !verified.startsWith('guest:')) return null;
    return verified.slice(6);
  }

  function requireHost(req, res, next) {
    if (!isLoopbackRequest(req)) {
      return res.status(403).json({ error: 'Host routes are restricted to localhost.' });
    }
    if (!isHostAuthenticated(req)) {
      return res.status(403).json({ error: 'Invalid or missing host key.' });
    }
    return next();
  }

  function requireMediaAccess(req, res, next) {
    if (isHostAuthenticated(req)) return next();
    const guestToken = getGuestTokenFromRequest(req);
    if (guestToken) return next();
    return res.status(403).send('Forbidden');
  }

  // Graceful shutdown helper
  let shuttingDown = false;
  async function shutdown(reason = 'Server shutting down.', exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[PopcornJam] Shutting down: ${reason}`);
    room.endJam(reason);
    await media.shutdown();
    server.close(() => {
      process.exit(exitCode);
    });
    // Ensure process exits promptly even if keep-alive sockets linger
    setTimeout(() => process.exit(exitCode), 1500).unref();
  }

  // Static frontend assets & local hls.js
  const publicDir = path.join(__dirname, 'public');
  const hlsDistFile = path.join(__dirname, 'node_modules', 'hls.js', 'dist', 'hls.min.js');
  const indexHtmlPath = path.join(publicDir, 'index.html');

  app.get('/vendor/hls.min.js', (req, res) => {
    res.sendFile(hlsDistFile);
  });

  app.use('/static', express.static(publicDir, { maxAge: '1h' }));

  // Health endpoint (non-sensitive)
  app.get('/api/health', (req, res) => {
    res.json({ ok: true, phase: room.state.phase });
  });

  // Host entry route (loopback + hostSecret)
  app.get('/host', (req, res) => {
    if (!isLoopbackRequest(req)) {
      return res.status(403).send('Host access is restricted to localhost.');
    }
    if (!isHostAuthenticated(req)) {
      return res.status(403).send('Invalid or missing host key. Open the exact Host URL printed in your terminal.');
    }
    const token = signToken(`host:${hostSecret}`, cookieSecret);
    setCookie(res, COOKIE_HOST, token);
    return res.sendFile(indexHtmlPath);
  });

  // Guest entry route
  app.get('/j/:roomId', (req, res) => {
    if (!safeEqual(String(req.params.roomId || ''), roomId)) {
      return res.status(404).send('Watch party room not found or expired.');
    }

    const existingToken = getGuestTokenFromRequest(req);
    if (!room.canClaimGuestSlot(existingToken)) {
      return res
        .status(403)
        .send(renderSimpleErrorPage('Room is full (2/2 viewers)', 'This PopcornJam link already has a Host and Guest connected.'));
    }

    // If no PIN required, issue guest cookie immediately
    if (!config.pin && !existingToken) {
      const slotToken = crypto.randomBytes(12).toString('hex');
      setCookie(res, COOKIE_GUEST, signToken(`guest:${slotToken}`, cookieSecret));
    }

    return res.sendFile(indexHtmlPath);
  });

  // Session bootstrap endpoint so frontend knows role, PIN state, and guest link
  app.get('/api/session', (req, res) => {
    const reqRole = req.query.view === 'host' ? 'host' : 'guest';
    if (reqRole === 'host' && isHostAuthenticated(req)) {
      const baseUrl = config.publicUrl || `http://localhost:${config.port}`;
      return res.json({
        authenticated: true,
        role: 'host',
        pinRequired: false,
        roomId,
        guestUrl: `${baseUrl}/j/${roomId}`,
        fileName: media.mediaInfo.fileName,
        mode: media.activeMode,
        durationSec: media.mediaInfo.durationSec,
      });
    }

    const guestToken = getGuestTokenFromRequest(req);
    if (!room.canClaimGuestSlot(guestToken)) {
      return res.status(403).json({
        authenticated: false,
        roomFull: true,
        error: 'Room is full (2/2 viewers).',
      });
    }

    if (guestToken) {
      return res.json({
        authenticated: true,
        role: 'guest',
        pinRequired: false,
        roomId,
        fileName: media.mediaInfo.fileName,
        mode: media.activeMode,
        durationSec: media.mediaInfo.durationSec,
      });
    }

    if (config.pin) {
      return res.json({
        authenticated: false,
        role: 'guest',
        pinRequired: true,
        roomId,
      });
    }

    // Auto-issue cookie if no PIN
    const slotToken = crypto.randomBytes(12).toString('hex');
    setCookie(res, COOKIE_GUEST, signToken(`guest:${slotToken}`, cookieSecret));
    return res.json({
      authenticated: true,
      role: 'guest',
      pinRequired: false,
      roomId,
      fileName: media.mediaInfo.fileName,
      mode: media.activeMode,
      durationSec: media.mediaInfo.durationSec,
    });
  });

  // Guest PIN verification
  app.post('/api/auth/pin', (req, res) => {
    if (!config.pin) {
      return res.json({ ok: true });
    }

    const clientKey = getClientKey(req);
    const now = Date.now();
    const record = pinAttempts.get(clientKey) || { count: 0, resetAt: now + PIN_COOLDOWN_MS };
    if (now > record.resetAt) {
      record.count = 0;
      record.resetAt = now + PIN_COOLDOWN_MS;
    }
    if (record.count >= PIN_MAX_ATTEMPTS) {
      const waitSec = Math.ceil((record.resetAt - now) / 1000);
      return res.status(429).json({ error: `Too many attempts. Try again in ${waitSec}s.` });
    }

    const providedRoomId = String((req.body && req.body.roomId) || '');
    const providedPin = String((req.body && req.body.pin) || '').trim();
    if (!safeEqual(providedRoomId, roomId) || !safeEqual(providedPin, config.pin)) {
      record.count += 1;
      pinAttempts.set(clientKey, record);
      const remaining = Math.max(0, PIN_MAX_ATTEMPTS - record.count);
      return res.status(401).json({
        error: remaining > 0 ? `Incorrect PIN (${remaining} tries left).` : 'Too many attempts. Please wait 30s.',
      });
    }

    const existingToken = getGuestTokenFromRequest(req);
    if (!room.canClaimGuestSlot(existingToken)) {
      return res.status(403).json({ error: 'Room is full (2/2 viewers).' });
    }

    pinAttempts.delete(clientKey);
    const slotToken = existingToken || crypto.randomBytes(12).toString('hex');
    setCookie(res, COOKIE_GUEST, signToken(`guest:${slotToken}`, cookieSecret));
    return res.json({ ok: true, role: 'guest' });
  });

  // Host API: Kill Jam
  app.post('/api/host/kill', requireHost, async (req, res) => {
    res.json({ ok: true });
    setTimeout(() => shutdown('Host ended the watch party.', 0), 100);
  });

  // Host API: Override Buffer Pause
  app.post('/api/host/override-pause', requireHost, (req, res) => {
    const result = room.overridePauseShield();
    res.json(result);
  });

  // Host API: Room Config Summary
  app.get('/api/host/config', requireHost, (req, res) => {
    const baseUrl = config.publicUrl || `http://localhost:${config.port}`;
    res.json({
      roomId,
      guestUrl: `${baseUrl}/j/${roomId}`,
      pinEnabled: !!config.pin,
      media: media.getSummary(),
    });
  });

  // Secure HLS serving with strict path traversal defense
  // Express 5 compatible explicit parameter route
  app.get('/hls/:gen/:filename', requireMediaAccess, (req, res) => {
    const genRaw = String(req.params.gen || '');
    const filename = String(req.params.filename || '');

    if (!/^\d+$/.test(genRaw)) {
      return res.status(400).send('Invalid generation');
    }
    if (!/^(playlist\.m3u8|seg_\d{5}\.ts)$/.test(filename)) {
      return res.status(403).send('Forbidden');
    }

    const resolvedBase = path.resolve(TEMP_ROOT);
    const filePath = path.resolve(resolvedBase, `gen_${genRaw}`, filename);
    if (!filePath.startsWith(resolvedBase + path.sep)) {
      return res.status(403).send('Forbidden');
    }

    if (!fs.existsSync(filePath)) {
      return res.status(404).send('Segment not found');
    }

    if (filename.endsWith('.m3u8')) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    } else {
      res.setHeader('Content-Type', 'video/mp2t');
      res.setHeader('Cache-Control', 'public, max-age=60');
    }

    return res.sendFile(filePath, (err) => {
      if (err && !res.headersSent) {
        res.status(err.statusCode || 404).end();
      }
    });
  });

  // Root redirect / clean landing message
  app.get('/', (req, res) => {
    res
      .status(200)
      .send(
        renderSimpleErrorPage(
          'PopcornJam is running',
          'Open the Host URL or Guest invite URL printed in the Host terminal.'
        )
      );
  });

  // Express 5 catch-all middleware (no legacy '*' route)
  app.use((req, res) => {
    res.status(404).send('Not found');
  });

  // Socket.IO auth middleware
  io.use((socket, next) => {
    const req = socket.request;
    const cookies = parseCookies(req.headers.cookie);
    const preferredRole = socket.handshake.auth && socket.handshake.auth.role;

    const hostVerified = verifySignedToken(cookies[COOKIE_HOST], cookieSecret);
    if (
      preferredRole !== 'guest' &&
      isLoopbackRequest(req) &&
      hostVerified &&
      safeEqual(hostVerified, `host:${hostSecret}`)
    ) {
      socket.data.role = 'host';
      socket.data.slotToken = hostSecret;
      return next();
    }

    const guestVerified = verifySignedToken(cookies[COOKIE_GUEST], cookieSecret);
    if (guestVerified && guestVerified.startsWith('guest:')) {
      const slotToken = guestVerified.slice(6);
      if (!room.canClaimGuestSlot(slotToken)) {
        return next(new Error('Room is full (2/2 viewers).'));
      }
      socket.data.role = 'guest';
      socket.data.slotToken = slotToken;
      return next();
    }

    return next(new Error('Unauthorized'));
  });

  io.on('connection', (socket) => room.handleConnection(socket));

  // Shutdown hooks
  process.on('SIGINT', () => shutdown('SIGINT received', 0));
  process.on('SIGTERM', () => shutdown('SIGTERM received', 0));
  process.on('uncaughtException', (err) => {
    console.error('[PopcornJam] Uncaught exception:', err);
    shutdown('Uncaught exception', 1);
  });
  process.on('exit', () => {
    media.cleanupSync();
  });

  server.listen(config.port, () => {
    const summary = media.getSummary();
    const baseUrl = config.publicUrl || `http://localhost:${config.port}`;
    const hostUrl = `http://localhost:${config.port}/host?key=${hostSecret}`;
    const guestUrl = `${baseUrl}/j/${roomId}`;

    console.log('');
    console.log('====================================================');
    console.log('  PopcornJam — Ready to Stream');
    console.log('====================================================');
    console.log(`  Movie      : ${summary.fileName}`);
    console.log(`  Duration   : ${formatDuration(summary.durationSec)} (${summary.durationSec.toFixed(1)}s)`);
    console.log(`  Video      : ${summary.video.codec} (${summary.video.pixFmt}) ${summary.video.width}x${summary.video.height}`);
    console.log(`  Audio      : ${summary.audio ? `${summary.audio.codec} (${summary.audio.channels}ch)` : 'none'}`);
    console.log(`  Bitrate    : ~${summary.bitRateMbps || '?'} Mbps`);
    console.log(`  Mode       : ${summary.mode}${summary.useCudaHwaccel ? ' (CUDA hwaccel)' : ''}`);
    console.log(`  Throttle   : ${summary.hasReadrate ? '-readrate 1.5 (burst 120s)' : 'fallback list_size=150'}`);
    console.log(`  PIN Gate   : ${config.pin ? 'ENABLED (4-digit)' : 'Disabled'}`);
    if (summary.warning) {
      console.log(`  WARNING    : ${summary.warning}`);
    }
    console.log('----------------------------------------------------');
    console.log(`  Host URL   : ${hostUrl}`);
    console.log(`  Guest URL  : ${guestUrl}`);
    console.log('----------------------------------------------------');
    console.log('  Tip: Keep your Windows laptop plugged in & awake.');
    console.log('  Press Ctrl+C to stop FFmpeg and purge temp files.');
    console.log('====================================================');
    console.log('');
  });
}

function renderSimpleErrorPage(title, message) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>PopcornJam — ${escapeHtml(title)}</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0d0f12; color: #e5e7eb; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .card { width: min(92vw, 440px); background: #161a20; border: 1px solid #262c36; border-radius: 14px; padding: 28px; text-align: center; }
    h1 { margin: 0 0 10px; font-size: 20px; font-weight: 600; }
    p { margin: 0; color: #9ca3af; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

main();
