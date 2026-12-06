# mmmusic-proxy

Tiny relay so the MM Music site + editor can reach the Google Apps Script
backend even when the phone's network can't reach script.google.com directly.
Zero dependencies, Node >= 18.

It forwards every request to the Apps Script exec URL (MM Music API) and
returns the JSON response with CORS headers. No secrets are stored here: the
exec URL is the same public endpoint the site already calls from the browser,
and the editor password (API key) is only ever passed through, never stored.

Deploy: import the repo moehtetdata/mmmusic-proxy into Vercel (no env vars
needed — the exec URL is in server.js). Health check: GET /health.
