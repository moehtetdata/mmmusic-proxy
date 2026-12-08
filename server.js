// mmmusic-proxy — tiny relay so the MM Music site + editor can reach the
// Google Apps Script backend even when the phone's network can't reach
// script.google.com directly. Zero dependencies, Node >= 18.
//
// It also streams Drive audio (/audio?id=<driveFileId>) so songs play on
// connections where drive.google.com itself is blocked or too slow (the
// user's VPN). Audio is served in small Range chunks (max 1 MB per
// response) so a slow client never hits Vercel's function time limit;
// the browser's <audio> element fetches the next chunk as needed.
// No secrets are stored here: the exec URL is the same public endpoint
// the site already calls from the browser, and the editor password
// (API key) is only ever passed through, never stored.
const http = require('http');

const EXEC_URL = 'https://script.google.com/macros/s/AKfycbwpdsp9-uHG9bETjofJvoKjC2aeMF9YzT1GDtxxv-KX3t3MIUK9xq2yrE40YQjLT31I/exec';
const CHUNK_MAX = 262144; // 256 KB per audio response — small enough that
// even a very slow client finishes inside Vercel's function time limit

/* ---------- Web Push (new-song notifications) ---------- */
let webpush = null;
try {
  webpush = require('web-push');
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(
      'mailto:juniormoexx@gmail.com',
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
  }
} catch (e) { webpush = null; }

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString();
}

async function handleSubscribe(req, res) {
  try {
    const sub = JSON.parse(await readBody(req));
    if (!sub || !sub.endpoint) throw new Error('bad subscription');
    // Save the subscription in the Sheet via Apps Script (doPost action=subscribe).
    const r = await fetch(EXEC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'subscribe', sub: sub }),
      redirect: 'follow',
    });
    const ok = r.ok;
    cors(res);
    res.writeHead(ok ? 200 : 502, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: ok }));
  } catch (e) {
    cors(res);
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
  }
}

async function handleNotify(req, res) {
  cors(res);
  if (!webpush || !process.env.VAPID_PRIVATE_KEY) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'push not configured' }));
  }
  let info = {};
  try { info = JSON.parse(await readBody(req)); } catch (e) {}
  const title = String(info.title || 'MM Music');
  const artist = String(info.artist || '');
  const payload = JSON.stringify({
    title: '🎵 ' + title,
    body: artist ? (artist + ' — သီချင်းအသစ် ရောက်ပြီ!') : 'သီချင်းအသစ် ရောက်ပြီ!',
    url: '/',
  });
  try {
    const key = process.env.MM_EDIT_KEY ? ('&key=' + encodeURIComponent(process.env.MM_EDIT_KEY)) : '';
    const r = await fetch(EXEC_URL + '?action=listSubs' + key, { redirect: 'follow' });
    const d = await r.json();
    const subs = (d && d.ok && Array.isArray(d.subs)) ? d.subs : [];
    let sent = 0, failed = 0;
    await Promise.all(subs.map(async (s) => {
      try {
        const sub = (typeof s === 'string') ? JSON.parse(s) : s;
        await webpush.sendNotification(sub, payload);
        sent++;
      } catch (e) { failed++; }
    }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, sent: sent, failed: failed, total: subs.length }));
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
  }
}

/* ---------- YouTube search (key stays server-side) ---------- */
async function handleYtSearch(req, res) {
  cors(res);
  const key = process.env.YT_API_KEY;
  if (!key) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'yt not configured' }));
  }
  const u = new URL(req.url, 'http://localhost');
  const q = (u.searchParams.get('q') || '').trim();
  if (q.length < 2) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'query too short' }));
  }
  try {
    const api = 'https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoCategoryId=10&maxResults=50&q=' + encodeURIComponent(q) + '&key=' + encodeURIComponent(key);
    const r = await fetch(api);
    const text = await r.text();
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    return res.end(text);
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'yt search failed: ' + (e && e.message) }));
  }
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
}

function driveId(s) {
  s = String(s || '').trim();
  var m = s.match(/\/file\/d\/([A-Za-z0-9_-]+)/) || s.match(/[?&]id=([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s;
  return '';
}

async function handleAudio(req, res, u) {
  var id = driveId(u.searchParams.get('id') || u.searchParams.get('file'));
  if (!id) {
    cors(res);
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'missing id' }));
  }
  // Parse the client's Range header; clamp to one small chunk so a slow
  // client finishes inside the function's time limit.
  var start = 0, end = CHUNK_MAX - 1, hasRange = false;
  var rh = req.headers.range || '';
  var m = rh.match(/bytes=(\d*)-(\d*)/);
  if (m) {
    hasRange = true;
    if (m[1] !== '') start = parseInt(m[1], 10);
    if (m[2] !== '') {
      end = parseInt(m[2], 10);
    } else {
      // Open-ended range (e.g. "bytes=262144-"): serve one chunk from start.
      end = start + CHUNK_MAX - 1;
    }
  }
  if (end < start) end = start + CHUNK_MAX - 1;
  if (end - start + 1 > CHUNK_MAX) end = start + CHUNK_MAX - 1;
  var rangeHdr = 'bytes=' + start + '-' + end;
  try {
    var r = await fetch('https://drive.google.com/uc?export=download&id=' + id, {
      headers: { Range: rangeHdr },
      redirect: 'follow',
    });
    var buf = Buffer.from(await r.arrayBuffer());
    var ctype = r.headers.get('content-type') || 'audio/mpeg';
    if (/^text\/html/i.test(ctype)) {
      // Drive returned a sign-in page: the file is private (not shared
      // "Anyone with the link"). Answer 403 + no-store so the browser
      // never caches the sign-in page as if it were audio.
      cors(res);
      res.setHeader('Cache-Control', 'no-store');
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'file not shared publicly' }));
    }
    var total = null;
    var cr = r.headers.get('content-range') || '';
    var tm = cr.match(/\/(\d+)/);
    if (tm) total = parseInt(tm[1], 10);
    cors(res);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', ctype);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    if (r.status === 206 && total !== null) {
      res.setHeader('Content-Range', 'bytes ' + start + '-' + (start + buf.length - 1) + '/' + total);
      res.setHeader('Content-Length', buf.length);
      res.writeHead(206);
    } else {
      // Drive answered without a range (small file or no range support):
      // serve what we got as a complete response.
      res.setHeader('Content-Length', buf.length);
      res.writeHead(200);
    }
    return res.end(buf);
  } catch (e) {
    cors(res);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'audio failed: ' + (e && e.message) }));
  }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    return res.end();
  }

  if (u.pathname === '/health') {
    cors(res);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, api: 'mmmusic-proxy' }));
  }

  if (u.pathname === '/audio' && req.method === 'GET') {
    return handleAudio(req, res, u);
  }

  if (u.pathname === '/api/subscribe' && req.method === 'POST') {
    return handleSubscribe(req, res);
  }

  if (u.pathname === '/api/notify' && req.method === 'POST') {
    return handleNotify(req, res);
  }

  if (u.pathname === '/api/yt-search' && req.method === 'GET') {
    return handleYtSearch(req, res);
  }

  try {
    const target = EXEC_URL + (u.search || '');
    let body;
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = Buffer.concat(chunks).toString();
    }
    const r = await fetch(target, {
      method: req.method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body || undefined,
      redirect: 'follow',
    });
    const text = await r.text();
    cors(res);
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    res.end(text);
  } catch (e) {
    cors(res);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'proxy failed: ' + (e && e.message) }));
  }
});

const PORT = process.env.PORT || 3000;
// Only bind a port when run directly (node server.js). When Vercel imports
// this file as a function, it uses the exported server instead.
if (require.main === module) {
  server.listen(PORT, () => console.log('mmmusic-proxy on ' + PORT));
}
module.exports = server;
