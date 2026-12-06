// mmmusic-proxy — tiny relay so the MM Music site + editor can reach the
// Google Apps Script backend even when the phone's network can't reach
// script.google.com directly. Zero dependencies, Node >= 18.
// It forwards every request to the Apps Script exec URL and returns the
// JSON response with CORS headers. No secrets are stored here: the exec URL
// is the same public endpoint the site already calls from the browser, and
// the editor password (API key) is only ever passed through, never stored.
const http = require('http');

const EXEC_URL = 'https://script.google.com/macros/s/AKfycbwpdsp9-uHG9bETjofJvoKjC2aeMF9YzT1GDtxxv-KX3t3MIUK9xq2yrE40YQjLT31I/exec';

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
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
