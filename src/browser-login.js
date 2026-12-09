// "Sign in with Browser": sign in on soundcloud.com in the user's normal browser
// (where "Continue with Google" works), then hand the session to the app.
//
// Flow:
//  1. start() runs a tiny HTTP server on 127.0.0.1 (only while sign-in is in progress)
//     and the app opens its setup page in the system browser.
//  2. The user signs in on soundcloud.com and clicks the "→ SoundCloud Desktop" bookmarklet
//     (dragged once from the setup page to the bookmarks bar).
//  3. The bookmarklet reads the oauth_token cookie (SoundCloud's own JS reads/writes it,
//     so it is not HttpOnly) and POSTs it to http://127.0.0.1:<port>/token as a form.
//  4. onToken(token) in the main process verifies it and asks the user to confirm
//     ("Sign in as <name>?") before the app uses it. That confirmation is what stops
//     any other website from logging the app into a foreign account via this endpoint.

const http = require('http');
const { URLSearchParams } = require('url');

// Fixed ports so a bookmarklet saved once keeps working. The first free one is used.
const PORTS = [47615, 47616, 47617, 47618, 47619];
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_BODY = 8 * 1024;

let server = null;
let port = 0;
let idleTimer = null;
let busy = false;
let opts = { onToken: async () => ({ ok: false, error: 'Not ready' }), log: () => {} };

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function bookmarkletFor(p) {
  const code = `(function(){
if(!/(^|\\.)soundcloud\\.com$/.test(location.hostname)){alert('Open soundcloud.com (signed in), then click this bookmark again.');return;}
var m=document.cookie.match(/(?:^|;\\s*)oauth_token=([^;]+)/);
if(!m){alert('You are not signed in to SoundCloud in this browser yet. Sign in first, then click this bookmark again.');return;}
var f=document.createElement('form');f.method='POST';f.action='http://127.0.0.1:${p}/token';f.style.display='none';
var i=document.createElement('input');i.type='hidden';i.name='token';i.value=decodeURIComponent(m[1]);
f.appendChild(i);document.body.appendChild(f);f.submit();
})();`;
  return 'javascript:' + code.replace(/\n/g, '');
}

const PAGE_STYLE = `
  :root{color-scheme:dark}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    font:15px/1.55 "Segoe UI",system-ui,sans-serif;background:#121212;color:#e6e6e6}
  main{max-width:620px;padding:36px 40px;background:#1b1b1b;border:1px solid #2c2c2c;border-radius:14px}
  h1{font-size:22px;margin:0 0 6px} p{color:#b3b3b3;margin:0 0 16px}
  ol{padding-left:22px;margin:0 0 20px} li{margin-bottom:12px}
  b{color:#fff} .muted{font-size:13px;color:#8c8c8c}
  .bm{display:inline-block;padding:9px 16px;background:#ff5500;color:#fff;border-radius:8px;
    font-weight:600;text-decoration:none;cursor:grab;margin:6px 0 2px}
  .btn{display:inline-block;padding:8px 14px;border:1px solid #3a3a3a;border-radius:8px;color:#e6e6e6;
    text-decoration:none;background:#262626}
  .btn:hover{background:#303030}
  .ok{color:#5fd38d} .err{color:#ff6b6b}
`;

function page(title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head>
<body><main>${body}</main></body></html>`;
}

function setupPage() {
  const bm = bookmarkletFor(port);
  return page('Sign in to SoundCloud Desktop', `
    <h1>Sign in to SoundCloud Desktop</h1>
    <p>Google doesn't allow signing in inside desktop apps, so you sign in here, in your normal browser, and send the session to the app with one click.</p>
    <ol>
      <li><b>Once:</b> drag this button to your bookmarks bar (Ctrl+Shift+B shows the bar):<br>
        <a class="bm" href="${escapeHtml(bm)}" onclick="alert('Don\\'t click it here: drag it to the bookmarks bar.');return false;">→ SoundCloud Desktop</a><br>
        <span class="muted">You only need to do this the first time.</span></li>
      <li>Open <a class="btn" href="https://soundcloud.com/signin" rel="noreferrer">soundcloud.com</a> and sign in (Continue with Google works here).</li>
      <li>On soundcloud.com, click the <b>→ SoundCloud Desktop</b> bookmark.</li>
      <li>Confirm the sign-in in the SoundCloud Desktop window.</li>
    </ol>
    <p class="muted">This page only works while "Sign in with Browser" is open in the app (up to 15 minutes).</p>
  `);
}

function resultPage(ok, message) {
  return page(ok ? 'Signed in' : 'Sign-in failed', `
    <h1 class="${ok ? 'ok' : 'err'}">${ok ? 'Done' : 'Sign-in failed'}</h1>
    <p>${escapeHtml(message)}</p>
    <p class="muted">${ok ? 'You can close this tab and return to SoundCloud Desktop.' : 'Go back to soundcloud.com and try the bookmark again.'}</p>
    <a class="btn" href="https://soundcloud.com/" rel="noreferrer">Back to SoundCloud</a>
  `);
}

function send(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'"
  });
  res.end(html);
}

function resetIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    opts.log('[BrowserLogin] Idle timeout, stopping');
    stop();
  }, IDLE_TIMEOUT_MS);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handle(req, res) {
  // DNS-rebinding protection: only answer requests addressed to our loopback origin
  if (req.headers.host !== `127.0.0.1:${port}`) {
    send(res, 403, page('Forbidden', '<h1 class="err">Forbidden</h1>'));
    return;
  }
  const path = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && path === '/') {
    resetIdleTimer();
    send(res, 200, setupPage());
    return;
  }

  if (req.method === 'POST' && path === '/token') {
    resetIdleTimer();
    if (busy) {
      send(res, 429, resultPage(false, 'A sign-in is already waiting for confirmation in the app.'));
      return;
    }
    let token = '';
    try {
      const body = await readBody(req);
      token = new URLSearchParams(body).get('token') || '';
    } catch (e) {
      send(res, 400, resultPage(false, 'Invalid request.'));
      return;
    }
    if (!token) {
      send(res, 400, resultPage(false, 'No token received. Make sure you are signed in on soundcloud.com.'));
      return;
    }
    busy = true;
    let result;
    try {
      result = await opts.onToken(token);
    } catch (e) {
      result = { ok: false, error: e.message };
    } finally {
      busy = false;
    }
    if (result && result.ok) {
      send(res, 200, resultPage(true, result.username ? `SoundCloud Desktop is now signed in as ${result.username}.` : 'SoundCloud Desktop is now signed in.'));
      setTimeout(stop, 1000);
    } else {
      send(res, 200, resultPage(false, (result && result.error) || 'Sign-in was not completed.'));
    }
    return;
  }

  send(res, 404, page('Not found', '<h1 class="err">Not found</h1>'));
}

function listenOn(p) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      handle(req, res).catch((err) => {
        opts.log(`[BrowserLogin] Request error: ${err.message}`);
        try { send(res, 500, resultPage(false, 'Internal error.')); } catch (e) {}
      });
    });
    srv.once('error', () => resolve(null));
    srv.listen(p, '127.0.0.1', () => resolve(srv));
  });
}

/** Starts the local server (if needed) and returns the setup page URL. */
async function start(options) {
  opts = { ...opts, ...options };
  if (server) {
    resetIdleTimer();
    return `http://127.0.0.1:${port}/`;
  }
  for (const p of PORTS) {
    const srv = await listenOn(p);
    if (srv) {
      server = srv;
      port = p;
      break;
    }
  }
  if (!server) throw new Error(`Ports ${PORTS[0]}-${PORTS[PORTS.length - 1]} are all in use`);
  opts.log(`[BrowserLogin] Listening on 127.0.0.1:${port}`);
  resetIdleTimer();
  return `http://127.0.0.1:${port}/`;
}

function stop() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (server) {
    try { server.close(); } catch (e) {}
    server = null;
    opts.log('[BrowserLogin] Stopped');
  }
  busy = false;
}

module.exports = { start, stop, isRunning: () => Boolean(server) };
