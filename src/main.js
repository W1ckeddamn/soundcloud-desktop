const electron = require('electron');

// Handle case where process is started with ELECTRON_RUN_AS_NODE=1 or via plain node
// In this mode, require('electron') returns the electron binary path string instead of the API object
if (!electron || typeof electron === 'string' || !electron.app) {
  const { spawn } = require('child_process');
  const path = require('path');
  const electronBinary = typeof electron === 'string' ? electron : require('electron');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [path.join(__dirname, '..')], {
    env,
    stdio: 'inherit',
    windowsHide: false
  });
  child.on('close', (code) => process.exit(code || 0));
  return;
}

const { app, BrowserWindow, Menu, Tray, nativeImage, shell, ipcMain, globalShortcut, session, screen, dialog, webFrameMain } = electron;
const path = require('path');
const fs = require('fs');
const discordRPC = require('./discord-rpc');
const browserLogin = require('./browser-login');

// Set Windows AppUserModelId for taskbar grouping and thumbnail toolbar
app.setAppUserModelId('com.soundcloud.desktop');

// Command line switches for optimal audio playback, security, and Google Sign-In compatibility
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
// AutomationControlled: mask automation signals (prevents Google from detecting embedded automation context).
// WebAuth: disable the WebAuthn API (PublicKeyCredential). Otherwise Google starts a passkey /
// security-key sign-in that Electron hands to Windows, which pops up the system
// "Windows Security - insert your security key into the USB port" dialog over and over.
// Without WebAuthn Google falls back to password / phone prompt / other 2FA methods.
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled,WebAuth');

// In a packaged build __dirname is inside the read-only app.asar, so log to the user data folder
// (%APPDATA%\soundcloud-desktop\launch.log). In development keep the log next to the project.
const logFile = app.isPackaged
  ? path.join(app.getPath('userData'), 'launch.log')
  : path.join(__dirname, '..', 'launch.log');
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 5 * 1024 * 1024) {
      fs.writeFileSync(logFile, `[${new Date().toISOString()}] [LOG ROTATED]\n`);
    }
    fs.appendFile(logFile, line, () => {});
  } catch (e) {}
  if (process.env.DEBUG_SOUNDCLOUD) {
    console.log(`[SoundCloud Desktop] ${msg}`);
  }
}

process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err.stack || err);
});
process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection:', err.stack || err);
});

// Ensure single instance
const isSingleInstance = app.requestSingleInstanceLock();
if (!isSingleInstance) {
  app.quit();
  process.exit(0);
}

// Clean standard Chrome User-Agent built from the REAL embedded Chromium version.
// Removing the Electron token prevents Google from returning 'disallowed_useragent'.
// The major version MUST match the engine: Chromium also sends Sec-CH-UA client hints and
// exposes navigator.userAgentData with the real version, and Google rejects sign-in
// ("This browser or app may not be secure") when the UA string and client hints disagree.
// Chrome itself sends a reduced UA ("Chrome/<major>.0.0.0"), so we do the same.
const CHROME_MAJOR = String(process.versions.chrome || '').split('.')[0] || '130';
const CHROME_USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;

// Hosts that are allowed to load inside the app (SoundCloud itself + OAuth providers).
// Matching is done on the parsed hostname, not on a substring of the whole URL,
// so "https://evil.example/?next=google.com" is not treated as Google.
const SOUNDCLOUD_DOMAINS = ['soundcloud.com', 'sndcdn.com', 'soundcloud.cloud'];
const AUTH_PROVIDER_DOMAINS = [
  'accounts.google.com',
  'accounts.youtube.com',
  'google.com',
  'gstatic.com',
  'googleusercontent.com',
  'appleid.apple.com',
  'apple.com',
  'facebook.com',
  'fb.com'
];
const GOOGLE_AUTH_COOKIE_DOMAINS = ['google.com', 'youtube.com', 'googleusercontent.com'];

function getHostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

function hostMatches(url, domains) {
  const host = getHostname(url);
  if (!host) return false;
  return domains.some(d => host === d || host.endsWith('.' + d));
}

const isSoundCloudUrl = (url) => hostMatches(url, SOUNDCLOUD_DOMAINS);
const isAuthProviderUrl = (url) => hostMatches(url, AUTH_PROVIDER_DOMAINS);
const isInAppUrl = (url) => isSoundCloudUrl(url) || isAuthProviderUrl(url);
const isInternalUrl = (url) => !url || url.startsWith('about:') || url.startsWith('javascript:') || url.startsWith('blob:');

// SoundCloud's own sign-in / OAuth callback hosts (these must stay inside the popup)
const SOUNDCLOUD_AUTH_HOSTS = ['secure.soundcloud.com', 'api-auth.soundcloud.com', 'api.soundcloud.com', 'w.soundcloud.com'];
function isSoundCloudMainSiteUrl(url) {
  const host = getHostname(url);
  if (!isSoundCloudUrl(url)) return false;
  return !SOUNDCLOUD_AUTH_HOSTS.includes(host) && !/^\/(signin|connect|oauth|login)/i.test(safePath(url));
}

function safePath(url) {
  try { return new URL(url).pathname; } catch (e) { return ''; }
}

function openExternalSafe(url) {
  if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
    shell.openExternal(url).catch(err => log(`[Nav] openExternal failed: ${err.message}`));
  }
}

// Set global user agent fallback
app.userAgentFallback = CHROME_USER_AGENT;

let mainWindow = null;
let tray = null;
let isQuitting = false;
let thumbarInitialized = false;
let isHiddenInTray = false;

function hideWindowToTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  isHiddenInTray = true;
  mainWindow.setSkipTaskbar(true);
  mainWindow.minimize();
  updateTray(true);
  log('[Window] Hidden to tray (skipTaskbar + minimize)');
}

function showWindowFromTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  isHiddenInTray = false;
  mainWindow.setSkipTaskbar(false);
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  updateTray(true);
  log('[Window] Restored from tray');
  refreshTaskbarState();
  setTimeout(refreshTaskbarState, 200);
}

function toggleWindowFromTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (isHiddenInTray || mainWindow.isMinimized() || !mainWindow.isVisible()) {
    showWindowFromTray();
  } else {
    hideWindowToTray();
  }
}

// Settings path
const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    }
  } catch (err) {
    console.error('Failed to load settings:', err);
  }
  return {
    windowBounds: { width: 1280, height: 860 },
    isMaximized: false,
    closeToTray: true,
    minimizeToTray: false,
    discordRPC: true
  };
}

function saveSettings(settings) {
  try {
    const dir = path.dirname(SETTINGS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to save settings:', err);
  }
}

function isBoundsOnScreen(bounds) {
  if (!bounds || typeof bounds.x !== 'number' || typeof bounds.y !== 'number' ||
      typeof bounds.width !== 'number' || typeof bounds.height !== 'number' ||
      bounds.width < 400 || bounds.height < 400) {
    return false;
  }
  try {
    const displays = screen.getAllDisplays();
    return displays.some(display => {
      const { x, y, width, height } = display.bounds;
      return (
        bounds.x < x + width &&
        bounds.x + bounds.width > x &&
        bounds.y < y + height &&
        bounds.y + bounds.height > y
      );
    });
  } catch (e) {
    return bounds.width >= 400 && bounds.height >= 400;
  }
}

const appSettings = loadSettings();

// Player State
let currentState = {
  isPlaying: false,
  hasTrack: false,
  title: '',
  artist: '',
  artwork: '',
  trackUrl: '',
  progress: 0,
  timePassed: '',
  duration: '',
  currentSeconds: 0,
  durationSeconds: 0,
  canPrev: false,
  canNext: false,
  isLiked: false
};

// Paths to icons
const ASSETS_PATH = path.join(__dirname, '..', 'assets');
const THUMBAR_PATH = path.join(ASSETS_PATH, 'thumbar');

const thumbarIcons = {
  play: nativeImage.createFromPath(path.join(THUMBAR_PATH, 'play.png')),
  pause: nativeImage.createFromPath(path.join(THUMBAR_PATH, 'pause.png')),
  prev: nativeImage.createFromPath(path.join(THUMBAR_PATH, 'prev.png')),
  next: nativeImage.createFromPath(path.join(THUMBAR_PATH, 'next.png'))
};

const appIcon = nativeImage.createFromPath(path.join(ASSETS_PATH, 'icon.ico'));
const trayIcon = nativeImage.createFromPath(path.join(ASSETS_PATH, 'icon.ico'));


// Send player command to renderer
function sendPlayerCommand(cmd, arg) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('player:command', cmd, arg);
  }
}

// Update Windows Taskbar Thumbnail Toolbar (ThumbarButtons)
let lastThumbarKey = '';
function updateThumbar(force = false) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || isHiddenInTray) return;

  const { isPlaying, hasTrack, canNext, canPrev } = currentState;
  const thumbarKey = `${isPlaying}_${hasTrack}_${canNext}_${canPrev}`;
  if (!force && thumbarInitialized && thumbarKey === lastThumbarKey) {
    return;
  }

  const playPauseTooltip = isPlaying ? 'Pause' : 'Play';
  const playPauseIcon = isPlaying ? thumbarIcons.pause : thumbarIcons.play;

  const prevFlags = (hasTrack && canPrev) ? [] : ['disabled'];
  const nextFlags = (hasTrack && canNext) ? [] : ['disabled'];
  const playFlags = hasTrack ? [] : ['disabled'];

  const buttons = [
    {
      tooltip: 'Previous Track',
      icon: thumbarIcons.prev,
      flags: prevFlags,
      click() {
        sendPlayerCommand('prev');
      }
    },
    {
      tooltip: playPauseTooltip,
      icon: playPauseIcon,
      flags: playFlags,
      click() {
        sendPlayerCommand('togglePlay');
      }
    },
    {
      tooltip: 'Next Track',
      icon: thumbarIcons.next,
      flags: nextFlags,
      click() {
        sendPlayerCommand('next');
      }
    }
  ];

  try {
    const success = mainWindow.setThumbarButtons(buttons);
    if (success) {
      thumbarInitialized = true;
      lastThumbarKey = thumbarKey;
      log(`[Thumbar] setThumbarButtons succeeded (${thumbarKey})`);
    } else {
      log(`[Thumbar] setThumbarButtons returned false, scheduling retry`);
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
          const retrySuccess = mainWindow.setThumbarButtons(buttons);
          if (retrySuccess) {
            thumbarInitialized = true;
            lastThumbarKey = thumbarKey;
            log(`[Thumbar] Retry setThumbarButtons succeeded`);
          }
        }
      }, 200);
    }
  } catch (err) {
    log(`[Thumbar] Error setting thumbar buttons: ${err.message}`);
  }
}

function refreshTaskbarState() {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
  lastThumbarKey = '';
  updateThumbar(true);
  updateProgressBar();
}

// Update Windows Taskbar Progress Bar
function updateProgressBar() {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  if (currentState.hasTrack && currentState.progress > 0) {
    mainWindow.setProgressBar(currentState.progress, {
      mode: currentState.isPlaying ? 'normal' : 'paused'
    });
  } else {
    mainWindow.setProgressBar(-1);
  }
}

// Update System Tray Menu and Tooltip
let lastTrayKey = '';
function updateTray(force = false) {
  if (!tray) return;

  const trackLabel = currentState.title
    ? `${currentState.title} - ${currentState.artist || 'SoundCloud'}`
    : 'SoundCloud Desktop';

  tray.setToolTip(trackLabel);

  const isWinVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && !isHiddenInTray && !mainWindow.isMinimized() && mainWindow.isVisible());
  const trayKey = `${currentState.title}_${currentState.artist}_${currentState.isPlaying}_${currentState.hasTrack}_${currentState.canNext}_${currentState.canPrev}_${appSettings.closeToTray}_${appSettings.minimizeToTray}_${appSettings.discordRPC}_${isWinVisible}`;

  if (!force && trayKey === lastTrayKey) {
    return;
  }
  lastTrayKey = trayKey;

  const contextMenu = Menu.buildFromTemplate([
    {
      label: currentState.title ? currentState.title : 'No track playing',
      sublabel: currentState.artist || undefined,
      enabled: false
    },
    { type: 'separator' },
    {
      label: currentState.isPlaying ? 'Pause' : 'Play',
      enabled: currentState.hasTrack,
      click: () => sendPlayerCommand('togglePlay')
    },
    {
      label: 'Next Track',
      enabled: currentState.hasTrack && currentState.canNext,
      click: () => sendPlayerCommand('next')
    },
    {
      label: 'Previous Track',
      enabled: currentState.hasTrack && currentState.canPrev,
      click: () => sendPlayerCommand('prev')
    },
    { type: 'separator' },
    {
      label: isWinVisible ? 'Hide to Tray' : 'Show SoundCloud',
      click: () => {
        toggleWindowFromTray();
      }
    },
    {
      label: 'Close to Tray',
      type: 'checkbox',
      checked: appSettings.closeToTray,
      click: (menuItem) => {
        appSettings.closeToTray = menuItem.checked;
        saveSettings(appSettings);
        updateTray(true);
      }
    },
    {
      label: 'Minimize to Tray',
      type: 'checkbox',
      checked: Boolean(appSettings.minimizeToTray),
      click: (menuItem) => {
        appSettings.minimizeToTray = menuItem.checked;
        saveSettings(appSettings);
        updateTray(true);
      }
    },
    {
      label: 'Discord Rich Presence',
      type: 'checkbox',
      checked: appSettings.discordRPC !== false,
      click: (menuItem) => {
        appSettings.discordRPC = menuItem.checked;
        saveSettings(appSettings);
        discordRPC.setEnabled(menuItem.checked);
        if (menuItem.checked) {
          discordRPC.updateState(currentState);
        }
        updateTray(true);
      }
    },
    {
      label: 'Launch on Startup',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (menuItem) => {
        app.setLoginItemSettings({ openAtLogin: menuItem.checked });
        updateTray(true);
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
}

// ---------------------------------------------------------------------------
// OAuth popup handling (Google / Apple / Facebook sign-in)
// ---------------------------------------------------------------------------
let lastMainNavigationAt = 0;
const SC_AUTH_COOKIE = 'oauth_token';

function getPopupWindowOptions() {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  return {
    width: 520,
    height: 700,
    minWidth: 400,
    minHeight: 500,
    icon: appIcon,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    // Keep the sign-in popup above the main window so it can't get "lost" behind it
    parent,
    modal: false,
    show: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true
    }
  };
}

async function hasSoundCloudAuthCookie() {
  try {
    const cookies = await session.defaultSession.cookies.get({ domain: 'soundcloud.com', name: SC_AUTH_COOKIE });
    return cookies.some(c => c.value);
  } catch (e) {
    return false;
  }
}

function reloadMainWindowAfterLogin(reason) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const closedAt = Date.now();
  // Give SoundCloud a moment to pick up the new session itself; reload only if it didn't
  setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (lastMainNavigationAt > closedAt) {
      log(`[Auth] Main window already navigated after login (${reason}), no reload needed`);
      return;
    }
    log(`[Auth] Reloading main window after login (${reason})`);
    const current = mainWindow.webContents.getURL();
    if (isSoundCloudMainSiteUrl(current)) {
      mainWindow.webContents.reload();
    } else {
      mainWindow.loadURL('https://soundcloud.com/discover', { userAgent: CHROME_USER_AGENT });
    }
  }, 1500);
}

function setupAuthPopup(popupWin) {
  try { popupWin.setIcon(appIcon); } catch (e) {}

  const wc = popupWin.webContents;
  wc.setUserAgent(CHROME_USER_AGENT);

  let visitedAuthProvider = false;
  let finished = false;
  let hadAuthCookieBefore = null;
  hasSoundCloudAuthCookie().then(v => { hadAuthCookieBefore = v; });

  const trackUrl = (url, how) => {
    if (finished || popupWin.isDestroyed()) return;
    if (isAuthProviderUrl(url)) {
      if (!visitedAuthProvider) log(`[Auth] Popup reached auth provider: ${getHostname(url)}${safePath(url)} (${how})`);
      visitedAuthProvider = true;
      // Google's "This browser or app may not be secure" page: sign-in inside the app is
      // impossible, so close the popup and offer to continue in the web browser instead.
      if (isGoogleRejectedUrl(url)) {
        finished = true;
        log('[Auth] Google rejected in-app sign-in, offering browser sign-in');
        setImmediate(() => { if (!popupWin.isDestroyed()) popupWin.close(); });
        offerBrowserLoginAfterGoogleRejection();
      }
      return;
    }
    // The OAuth flow finished but the callback could not hand the result back to the
    // opener (e.g. opener severed by COOP) and SoundCloud loaded its main site inside the popup.
    // The session cookie is already set, so close the popup and refresh the main window.
    if (visitedAuthProvider && isSoundCloudMainSiteUrl(url)) {
      finished = true;
      log(`[Auth] Popup landed on SoundCloud main site after sign-in, closing it`);
      setImmediate(() => { if (!popupWin.isDestroyed()) popupWin.close(); });
    }
  };

  wc.on('did-navigate', (e, url) => trackUrl(url, 'navigate'));
  wc.on('did-redirect-navigation', (e, url) => trackUrl(url, 'redirect'));
  wc.on('did-navigate-in-page', (e, url) => trackUrl(url, 'in-page'));

  wc.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    // -3 = ERR_ABORTED (normal when a navigation is superseded / window closes)
    if (isMainFrame && code !== -3) {
      log(`[Auth] Popup failed to load ${getHostname(url)}: ${code} ${desc}`);
    }
  });

  wc.on('render-process-gone', (e, details) => {
    log(`[Auth] Popup renderer gone: ${details.reason}`);
  });

  // Nested popups (e.g. "Use another account", Google consent dialogs)
  wc.setWindowOpenHandler(({ url }) => {
    if (isInternalUrl(url) || isInAppUrl(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: getPopupWindowOptions() };
    }
    openExternalSafe(url);
    return { action: 'deny' };
  });
  wc.on('did-create-window', (child) => setupAuthPopup(child));

  // Links like "Privacy policy" / "Help" inside the provider page go to the real browser
  wc.on('will-navigate', (event, url) => {
    if (isInternalUrl(url) || isInAppUrl(url)) return;
    event.preventDefault();
    openExternalSafe(url);
  });

  // Simple context menu so a stuck sign-in page can be reloaded / inspected
  wc.on('context-menu', () => {
    Menu.buildFromTemplate([
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: 'Reload', click: () => wc.reload() },
      { type: 'separator' },
      { label: 'Inspect (DevTools)', click: () => wc.openDevTools({ mode: 'detach' }) }
    ]).popup({ window: popupWin });
  });

  popupWin.on('closed', async () => {
    if (!visitedAuthProvider) return;
    const hasCookieNow = await hasSoundCloudAuthCookie();
    log(`[Auth] Sign-in popup closed (auth cookie before=${hadAuthCookieBefore}, now=${hasCookieNow})`);
    if (hasCookieNow && hadAuthCookieBefore === false) {
      reloadMainWindowAfterLogin('popup closed with new session');
    } else if (!hasCookieNow) {
      log('[Auth] Popup closed without a SoundCloud session (cancelled or blocked by provider)');
    }
  });
}

// ---------------------------------------------------------------------------
// "Sign in from browser": import the SoundCloud session token (oauth_token cookie)
// from the user's normal browser. Fallback for when Google blocks sign-in inside
// the embedded browser ("This browser or app may not be secure").
// ---------------------------------------------------------------------------
let tokenLoginWindow = null;
let lastSoundCloudClientId = '';

// The SoundCloud web app sends ?client_id=... with every api-v2 request; remember it so
// the token check below looks exactly like a request from the website itself.
function rememberSoundCloudClientId(url) {
  if (!url || !url.includes('api-v2.soundcloud.com')) return;
  try {
    const id = new URL(url).searchParams.get('client_id');
    if (id) lastSoundCloudClientId = id;
  } catch (e) {}
}

function normalizeSoundCloudToken(raw) {
  let t = String(raw || '').trim();
  t = t.replace(/^oauth_token\s*[=:]\s*/i, '');   // "oauth_token=..." copied with its name
  t = t.replace(/^(authorization\s*:\s*)?oauth\s+/i, ''); // "Authorization: OAuth ..." header value
  t = t.replace(/^["']|["';]$/g, '').trim();
  return t;
}

// SoundCloud stores the token in the cookie verbatim (no encoding), and its format has
// changed over time (old "2-123456-..." tokens, newer long JWT-like ones), so only reject
// what can't be a cookie value at all: whitespace, ; , " \ and non-ASCII characters.
function isPlausibleSoundCloudToken(token) {
  return typeof token === 'string' &&
    token.length >= 10 && token.length <= 8192 &&
    /^[\x21-\x7e]+$/.test(token) &&
    !/[;,"\\]/.test(token);
}

// Log only the shape of a rejected value (never the value itself)
function describeTokenShape(token) {
  const s = String(token || '');
  const odd = [...new Set(s.replace(/[A-Za-z0-9._-]/g, ''))].map(c => {
    const code = c.charCodeAt(0);
    return code > 0x20 && code < 0x7f ? c : `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
  });
  return `length=${s.length}, other chars=[${odd.join(' ')}]`;
}

async function verifySoundCloudToken(token) {
  const url = new URL('https://api-v2.soundcloud.com/me');
  if (lastSoundCloudClientId) url.searchParams.set('client_id', lastSoundCloudClientId);
  try {
    const res = await session.defaultSession.fetch(url.toString(), {
      headers: { Authorization: `OAuth ${token}`, Accept: 'application/json' },
      bypassCustomProtocolHandlers: true
    });
    if (res.status === 401 || res.status === 403) {
      return { valid: false, error: 'SoundCloud rejected this token. Copy the oauth_token value again (make sure you are signed in on soundcloud.com).' };
    }
    if (!res.ok) {
      log(`[TokenLogin] Token check returned HTTP ${res.status}, accepting token without verification`);
      return { valid: true, unverified: true };
    }
    const me = await res.json().catch(() => ({}));
    return { valid: true, username: me.username || me.permalink || '' };
  } catch (err) {
    log(`[TokenLogin] Token check failed (${err.message}), accepting token without verification`);
    return { valid: true, unverified: true };
  }
}

async function applySoundCloudToken(token) {
  const ses = session.defaultSession;
  // Drop any old/expired token cookies (host-only or domain) before setting the new one
  try {
    const old = await ses.cookies.get({ name: SC_AUTH_COOKIE });
    for (const c of old) {
      const domain = (c.domain || '').replace(/^\./, '');
      if (domain === 'soundcloud.com' || domain.endsWith('.soundcloud.com')) {
        await ses.cookies.remove(`https://${domain}${c.path || '/'}`, c.name).catch(() => {});
      }
    }
  } catch (e) {}

  await ses.cookies.set({
    // Host-only cookie on soundcloud.com, exactly like the website sets it
    // (domainStrict), so signing out on the site removes it as well
    url: 'https://soundcloud.com',
    path: '/',
    name: SC_AUTH_COOKIE,
    value: token,
    secure: true,
    httpOnly: false,
    sameSite: 'lax',
    expirationDate: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60
  });
  await ses.cookies.flushStore().catch(() => {});
}

function openTokenLoginWindow() {
  if (tokenLoginWindow && !tokenLoginWindow.isDestroyed()) {
    tokenLoginWindow.show();
    tokenLoginWindow.focus();
    return;
  }
  tokenLoginWindow = new BrowserWindow({
    width: 560,
    height: 540,
    resizable: false,
    minimizable: false,
    maximizable: false,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: true,
    show: false,
    icon: appIcon,
    title: 'Sign in from browser',
    backgroundColor: '#121212',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'token-login-preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      // Separate in-memory session: this page needs no cookies and must not touch SoundCloud's
      partition: 'token-login'
    }
  });
  tokenLoginWindow.setMenu(null);
  tokenLoginWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  tokenLoginWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  tokenLoginWindow.once('ready-to-show', () => tokenLoginWindow && tokenLoginWindow.show());
  tokenLoginWindow.on('closed', () => { tokenLoginWindow = null; });
  tokenLoginWindow.loadFile(path.join(__dirname, 'token-login.html'));
}

function isFromTokenLoginWindow(event) {
  return Boolean(tokenLoginWindow && !tokenLoginWindow.isDestroyed() &&
    event.sender === tokenLoginWindow.webContents);
}

ipcMain.handle('token-login:submit', async (event, rawToken) => {
  if (!isFromTokenLoginWindow(event)) return { ok: false, error: 'Not allowed' };
  const token = normalizeSoundCloudToken(rawToken);
  // SoundCloud tokens look like "2-123456-123456789-AbCdEfGh123"
  if (!isPlausibleSoundCloudToken(token)) {
    log(`[TokenLogin] Rejected pasted value: ${describeTokenShape(token)}`);
    return { ok: false, error: 'This does not look like an oauth_token value. Copy only the Value column of the cookie.' };
  }
  const check = await verifySoundCloudToken(token);
  if (!check.valid) {
    log('[TokenLogin] Token rejected by SoundCloud');
    return { ok: false, error: check.error };
  }
  try {
    await applySoundCloudToken(token);
  } catch (err) {
    log(`[TokenLogin] Failed to store token cookie: ${err.message}`);
    return { ok: false, error: `Could not save the session: ${err.message}` };
  }
  log(`[TokenLogin] Session imported${check.unverified ? ' (unverified)' : ''}`);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.loadURL('https://soundcloud.com/discover', { userAgent: CHROME_USER_AGENT });
  }
  return { ok: true, username: check.username || '' };
});

// "Sign in with Browser": token arrives from the bookmarklet via the local server
async function handleBrowserLoginToken(rawToken) {
  const token = normalizeSoundCloudToken(rawToken);
  if (!isPlausibleSoundCloudToken(token)) {
    log(`[BrowserLogin] Rejected received value: ${describeTokenShape(token)}`);
    return { ok: false, error: 'The received value does not look like a SoundCloud session token.' };
  }
  const check = await verifySoundCloudToken(token);
  if (!check.valid) {
    log('[BrowserLogin] Token rejected by SoundCloud');
    return { ok: false, error: 'SoundCloud rejected this session. Sign in again on soundcloud.com and click the bookmark again.' };
  }

  // Bring the app to the front and let the user confirm the account. This is what stops
  // another website from silently logging the app into someone else's account.
  if (mainWindow && !mainWindow.isDestroyed()) {
    showWindowFromTray();
  }
  const who = check.username ? `as ${check.username}` : '(account name could not be checked)';
  const { response } = await dialog.showMessageBox(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
    type: 'question',
    buttons: ['Sign in', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    title: 'Sign in with Browser',
    message: `Sign in to SoundCloud Desktop ${who}?`,
    detail: 'The session was sent from your web browser. Only continue if you just clicked the "→ SoundCloud Desktop" bookmark yourself.'
  });
  if (response !== 0) {
    log('[BrowserLogin] Sign-in cancelled by user');
    return { ok: false, error: 'Sign-in was cancelled in the app.' };
  }

  try {
    await applySoundCloudToken(token);
  } catch (err) {
    log(`[BrowserLogin] Failed to store token cookie: ${err.message}`);
    return { ok: false, error: `The app could not save the session: ${err.message}` };
  }
  log(`[BrowserLogin] Session imported${check.unverified ? ' (unverified)' : ''}`);
  if (tokenLoginWindow && !tokenLoginWindow.isDestroyed()) tokenLoginWindow.close();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.loadURL('https://soundcloud.com/discover', { userAgent: CHROME_USER_AGENT });
  }
  return { ok: true, username: check.username || '' };
}

// accounts.google.com/v3/signin/rejected (and older /signin/rejected)
function isGoogleRejectedUrl(url) {
  return hostMatches(url, ['accounts.google.com']) && /\/signin\/rejected/i.test(safePath(url));
}

let googleRejectionDialogOpen = false;
async function offerBrowserLoginAfterGoogleRejection() {
  if (googleRejectionDialogOpen) return;
  googleRejectionDialogOpen = true;
  try {
    const { response } = await dialog.showMessageBox(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
      type: 'info',
      buttons: ['Continue in Browser', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      title: 'Google Sign-In',
      message: "Google doesn't allow signing in inside desktop apps.",
      detail: 'Sign in on soundcloud.com in your web browser (Continue with Google works there), ' +
        'then send the session to SoundCloud Desktop with one click.'
    });
    if (response === 0) startBrowserLogin();
  } finally {
    googleRejectionDialogOpen = false;
  }
}

// ---------------------------------------------------------------------------
// "Continue with Google in browser" button inside SoundCloud's own sign-in dialog
// ---------------------------------------------------------------------------
let signInButtonScript = '';
try {
  signInButtonScript = fs.readFileSync(path.join(__dirname, 'inject', 'signin-browser-button.js'), 'utf8');
} catch (err) {
  log(`[SignInButton] Could not load inject script: ${err.message}`);
}

function isSoundCloudSignInUrl(url) {
  return hostMatches(url, ['secure.soundcloud.com']) && /^\/(web-auth|signin)/i.test(safePath(url));
}

// Resolves when the injected button is clicked. The frame runs in its own (cross-origin)
// process, so the click is reported as the result of a script *we* run in that exact frame:
// no other page or frame can fake it.
const WAIT_FOR_CLICK_SCRIPT = 'new Promise(resolve => { window.__scDesktopNotify = () => resolve("clicked"); })';

async function waitForSignInButtonClicks(frame) {
  while (true) {
    let result;
    try {
      result = await frame.executeJavaScript(WAIT_FOR_CLICK_SCRIPT);
    } catch (e) {
      return; // frame navigated away or was destroyed
    }
    if (result !== 'clicked') return;
    log('[SignInButton] "Continue with Google in browser" clicked');
    startBrowserLogin();
  }
}

function setupSignInButtonInjection(contents) {
  if (!signInButtonScript) return;

  contents.on('did-frame-finish-load', async (event, isMainFrame, frameProcessId, frameRoutingId) => {
    let frame = null;
    try { frame = webFrameMain.fromId(frameProcessId, frameRoutingId); } catch (e) {}
    if (!frame || !isSoundCloudSignInUrl(frame.url)) return;
    try {
      const injected = await frame.executeJavaScript(signInButtonScript);
      // The script returns true only the first time it runs in a document
      if (injected === true) waitForSignInButtonClicks(frame);
    } catch (err) {
      log(`[SignInButton] Injection failed: ${err.message}`);
    }
  });
}

async function startBrowserLogin() {
  try {
    const url = await browserLogin.start({ onToken: handleBrowserLoginToken, log });
    await shell.openExternal(url);
  } catch (err) {
    log(`[BrowserLogin] Failed to start: ${err.message}`);
    dialog.showErrorBox('Sign in with Browser', `Could not start browser sign-in: ${err.message}\n\nUse Account > Sign in from Browser (Paste Token) instead.`);
  }
}

ipcMain.on('token-login:open-browser', (event) => {
  if (!isFromTokenLoginWindow(event)) return;
  openExternalSafe('https://soundcloud.com/signin');
});

ipcMain.on('token-login:close', (event) => {
  if (!isFromTokenLoginWindow(event)) return;
  tokenLoginWindow.close();
});

async function clearGoogleSignInData() {
  const ses = session.defaultSession;
  let removed = 0;
  try {
    const all = await ses.cookies.get({});
    for (const c of all) {
      const domain = (c.domain || '').replace(/^\./, '');
      if (!GOOGLE_AUTH_COOKIE_DOMAINS.some(d => domain === d || domain.endsWith('.' + d))) continue;
      const url = `http${c.secure ? 's' : ''}://${domain}${c.path || '/'}`;
      try {
        await ses.cookies.remove(url, c.name);
        removed++;
      } catch (e) {}
    }
    await ses.clearStorageData({
      origins: ['https://accounts.google.com', 'https://www.google.com', 'https://accounts.youtube.com'],
      storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage']
    });
  } catch (err) {
    log(`[Auth] Failed to clear Google sign-in data: ${err.message}`);
    throw err;
  }
  log(`[Auth] Cleared Google sign-in data (${removed} cookies)`);
  return removed;
}

function createWindow() {
  log(`createWindow() called`);
  const bounds = appSettings.windowBounds || { width: 1280, height: 860 };
  const isValidBounds = isBoundsOnScreen(bounds);

  mainWindow = new BrowserWindow({
    x: isValidBounds ? bounds.x : undefined,
    y: isValidBounds ? bounds.y : undefined,
    width: (bounds && bounds.width) || 1280,
    height: (bounds && bounds.height) || 860,
    minWidth: 800,
    minHeight: 600,
    icon: appIcon,
    title: 'SoundCloud',
    backgroundColor: '#121212',
    show: true,
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      backgroundThrottling: false,
      nodeIntegration: false,
      contextIsolation: true,
      spellcheck: false
    }
  });

  if (!isValidBounds) {
    mainWindow.center();
  }

  if (appSettings.isMaximized) {
    mainWindow.maximize();
  }

  // Prevent page title changes from overriding desktop client window title
  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault();
  });

  mainWindow.show();
  mainWindow.focus();

  // Update thumbar when window is ready
  mainWindow.once('ready-to-show', () => {
    log(`mainWindow ready-to-show fired`);
    setTimeout(refreshTaskbarState, 300);
  });

  log(`Step 4: Loading SoundCloud URL`);
  mainWindow.loadURL('https://soundcloud.com/discover', {
    userAgent: CHROME_USER_AGENT
  });
  log(`Step 5: loadURL returned`);

  // External link and OAuth popup handling
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // about:blank popups are used by OAuth flows (window.open() then location = provider URL)
    if (isInternalUrl(url) || isInAppUrl(url)) {
      log(`[Auth] Opening in-app popup: ${isInternalUrl(url) ? (url || '(empty)') : getHostname(url)}`);
      return { action: 'allow', overrideBrowserWindowOptions: getPopupWindowOptions() };
    }
    openExternalSafe(url);
    return { action: 'deny' };
  });

  setupSignInButtonInjection(mainWindow.webContents);

  mainWindow.webContents.on('did-create-window', (popupWin) => {
    setupAuthPopup(popupWin);
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isInternalUrl(url) || isInAppUrl(url)) return;
    event.preventDefault();
    openExternalSafe(url);
  });

  mainWindow.webContents.on('did-navigate', (event, url) => {
    lastMainNavigationAt = Date.now();
    if (isAuthProviderUrl(url)) {
      log(`[Auth] Main window navigated to auth provider: ${getHostname(url)}`);
    }
  });

  // Inject CSS to eliminate OneTrust dark filter
  mainWindow.webContents.on('dom-ready', () => {
    mainWindow.webContents.insertCSS(`
      .onetrust-pc-dark-filter,
      div[class*="onetrust-pc-dark-filter"] {
        display: none !important;
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
        z-index: -999999 !important;
      }
      body.ot-overlay-open {
        overflow: auto !important;
      }
    `);
  });

  // Right-click context menu with Inspect Element & navigation
  mainWindow.webContents.on('context-menu', (event, params) => {
    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Back',
        enabled: mainWindow.webContents.canGoBack(),
        click: () => mainWindow.webContents.goBack()
      },
      {
        label: 'Forward',
        enabled: mainWindow.webContents.canGoForward(),
        click: () => mainWindow.webContents.goForward()
      },
      {
        label: 'Reload',
        accelerator: 'CmdOrCtrl+R',
        click: () => mainWindow.webContents.reload()
      },
      { type: 'separator' },
      {
        label: 'Inspect Element (DevTools)',
        accelerator: 'F12',
        click: () => {
          mainWindow.webContents.inspectElement(params.x, params.y);
          if (!mainWindow.webContents.isDevToolsOpened()) {
            mainWindow.webContents.openDevTools();
          }
        }
      }
    ]);
    contextMenu.popup();
  });

  // Save window position and size on move or resize (debounced to prevent disk thrashing)
  let saveBoundsTimer = null;
  const saveBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(() => {
      saveBoundsTimer = null;
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isVisible() && !mainWindow.isMinimized() && !mainWindow.isMaximized()) {
        const b = mainWindow.getBounds();
        if (isBoundsOnScreen(b)) {
          appSettings.windowBounds = b;
        }
      }
      appSettings.isMaximized = mainWindow.isMaximized();
      saveSettings(appSettings);
    }, 500);
  };

  mainWindow.on('resize', saveBounds);
  mainWindow.on('move', saveBounds);

  // Minimize to tray logic
  mainWindow.on('minimize', (event) => {
    if (appSettings.minimizeToTray) {
      event.preventDefault();
      hideWindowToTray();
    }
  });

  // Close to tray logic
  mainWindow.on('close', (event) => {
    if (!isQuitting && appSettings.closeToTray) {
      event.preventDefault();
      hideWindowToTray();
    } else {
      mainWindow = null;
    }
  });

  // When window is restored from minimized or tray, refresh taskbar state
  mainWindow.on('restore', () => {
    if (isHiddenInTray) {
      isHiddenInTray = false;
      mainWindow.setSkipTaskbar(false);
      updateTray(true);
    }
    log('[Window] Restored: restoring thumbnail toolbar buttons');
    refreshTaskbarState();
    setTimeout(refreshTaskbarState, 200);
  });

  mainWindow.on('show', () => {
    log('[Window] Shown: refreshing taskbar state');
    refreshTaskbarState();
    setTimeout(refreshTaskbarState, 200);
  });

  mainWindow.on('focus', () => {
    if (!thumbarInitialized && !isHiddenInTray) {
      log('[Window] Focus: thumbnail toolbar not initialized, refreshing');
      refreshTaskbarState();
    }
  });

  // Create Application Menu
  const menuTemplate = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Hide to Tray',
          accelerator: 'CmdOrCtrl+W',
          click: () => hideWindowToTray()
        },
        { type: 'separator' },
        {
          label: 'Quit',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            isQuitting = true;
            app.quit();
          }
        }
      ]
    },
    {
      label: 'Playback',
      submenu: [
        {
          label: 'Play / Pause',
          accelerator: 'Space',
          click: () => sendPlayerCommand('togglePlay')
        },
        {
          label: 'Next Track',
          accelerator: 'CmdOrCtrl+Right',
          click: () => sendPlayerCommand('next')
        },
        {
          label: 'Previous Track',
          accelerator: 'CmdOrCtrl+Left',
          click: () => sendPlayerCommand('prev')
        },
        {
          label: 'Like Track',
          accelerator: 'CmdOrCtrl+L',
          click: () => sendPlayerCommand('like')
        }
      ]
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Reload',
          accelerator: 'CmdOrCtrl+R',
          click: () => mainWindow.reload()
        },
        {
          label: 'Toggle Developer Tools',
          accelerator: 'F12',
          click: () => mainWindow.webContents.toggleDevTools()
        },
        {
          label: 'Developer Tools (Alt)',
          accelerator: 'CmdOrCtrl+Shift+I',
          click: () => mainWindow.webContents.toggleDevTools()
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Account',
      submenu: [
        {
          label: 'Reload SoundCloud',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.loadURL('https://soundcloud.com/discover', { userAgent: CHROME_USER_AGENT });
            }
          }
        },
        { type: 'separator' },
        {
          label: 'Sign in with Browser (Google Works There)...',
          click: () => startBrowserLogin()
        },
        {
          label: 'Sign in from Browser (Paste Token)...',
          click: () => openTokenLoginWindow()
        },
        {
          label: 'Fix Google Sign-In (Clear Google Data)...',
          click: async () => {
            const { response } = await dialog.showMessageBox(mainWindow, {
              type: 'question',
              buttons: ['Clear', 'Cancel'],
              defaultId: 0,
              cancelId: 1,
              title: 'Fix Google Sign-In',
              message: 'Clear Google sign-in data?',
              detail: 'Removes Google cookies and cached login state stored by this app. ' +
                'Your SoundCloud session is not affected. Use this if "Continue with Google" ' +
                'gets stuck, loops, or says the browser may not be secure.'
            });
            if (response !== 0) return;
            try {
              const n = await clearGoogleSignInData();
              dialog.showMessageBox(mainWindow, {
                type: 'info',
                title: 'Fix Google Sign-In',
                message: 'Google sign-in data cleared.',
                detail: `${n} cookie(s) removed. Try "Continue with Google" again.`
              });
            } catch (err) {
              dialog.showErrorBox('Fix Google Sign-In', `Failed to clear data: ${err.message}`);
            }
          }
        }
      ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Open SoundCloud Website',
          click: () => shell.openExternal('https://soundcloud.com')
        },
        {
          label: 'About SoundCloud Desktop',
          click: () => {
            shell.openExternal('https://github.com');
          }
        }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(menuTemplate);
  Menu.setApplicationMenu(menu);
}

// Create System Tray
function createTray() {
  try {
    tray = new Tray(trayIcon);
    updateTray();

    tray.on('click', () => {
      toggleWindowFromTray();
    });
  } catch (err) {
    console.warn('Tray creation warning:', err);
  }
}

// Setup Global Media Keys
function registerMediaShortcuts() {
  try {
    globalShortcut.register('MediaPlayPause', () => sendPlayerCommand('togglePlay'));
    globalShortcut.register('MediaNextTrack', () => sendPlayerCommand('next'));
    globalShortcut.register('MediaPreviousTrack', () => sendPlayerCommand('prev'));
  } catch (err) {
    console.error('Failed to register global media shortcuts:', err);
  }
}

// IPC handler for player state updates from preload
let lastLoggedTitle = '';
let lastLoggedPlaying = null;

ipcMain.on('player:state', (event, state) => {
  currentState = state;

  if (state.title !== lastLoggedTitle || state.isPlaying !== lastLoggedPlaying) {
    lastLoggedTitle = state.title;
    lastLoggedPlaying = state.isPlaying;
    log(`[player:state] isPlaying=${state.isPlaying}, title="${state.title}", artist="${state.artist}"`);
  }

  // Update window title with now playing
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (state.hasTrack && state.title) {
      mainWindow.setTitle(`${state.title} - ${state.artist || 'SoundCloud'}`);
    } else {
      mainWindow.setTitle('SoundCloud');
    }
  }

  updateThumbar();
  updateProgressBar();
  updateTray();
  discordRPC.updateState(currentState);
});

// Second instance focus
app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    showWindowFromTray();
    mainWindow.flashFrame(true);
  }
});

// App Ready Lifecycle
app.on('before-quit', () => {
  log(`[EVENT] app before-quit fired, isQuitting=${isQuitting}`);
  isQuitting = true;
  try { discordRPC.destroy(); } catch (e) {}
  if (tray) {
    try { tray.destroy(); } catch (e) {}
    tray = null;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.destroy(); } catch (e) {}
    mainWindow = null;
  }
});

app.whenReady().then(() => {
  log(`app.whenReady() resolved`);

  // Ensure defaultSession uses clean standard Chrome User-Agent
  session.defaultSession.setUserAgent(CHROME_USER_AGENT);

  // Filter requests to remove any Electron / automation leaks
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    // Only the UA string is replaced. Sec-CH-UA* client hints are intentionally left as-is:
    // real Chrome always sends them over HTTPS, and stripping them (or letting their version
    // differ from the UA) is exactly what makes Google flag the browser as "not secure".
    details.requestHeaders['User-Agent'] = CHROME_USER_AGENT;
    rememberSoundCloudClientId(details.url);
    callback({ cancel: false, requestHeaders: details.requestHeaders });
  });

  createWindow();
  log(`createWindow() completed`);
  createTray();
  log(`createTray() completed`);
  registerMediaShortcuts();
  log(`registerMediaShortcuts() completed`);

  if (appSettings.discordRPC !== false) {
    try {
      discordRPC.connectRPC();
      log(`discordRPC.connectRPC() called`);
    } catch (e) {
      log(`discordRPC error: ${e.message}`);
    }
  }

  mainWindow.webContents.on('render-process-gone', (e, details) => {
    log(`[EVENT] render-process-gone: ${JSON.stringify(details)}`);
  });
  mainWindow.webContents.on('did-fail-load', (e, code, desc, url) => {
    log(`[EVENT] did-fail-load: ${code} ${desc} ${url}`);
  });
  mainWindow.on('close', (e) => {
    log(`[EVENT] mainWindow close event, isQuitting=${isQuitting}, closeToTray=${appSettings.closeToTray}`);
  });
  mainWindow.on('closed', () => {
    log(`[EVENT] mainWindow closed event`);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else if (mainWindow) {
      showWindowFromTray();
    }
  });
});

app.on('will-quit', () => {
  try { browserLogin.stop(); } catch (e) {}
  log(`[EVENT] app will-quit fired`);
  try { discordRPC.destroy(); } catch (e) {}
  globalShortcut.unregisterAll();
});

app.on('quit', (e, code) => {
  log(`[EVENT] app quit event fired, code=${code}`);
});

app.on('window-all-closed', () => {
  log(`[EVENT] app window-all-closed fired, isQuitting=${isQuitting}, closeToTray=${appSettings.closeToTray}`);
  if (isQuitting || !appSettings.closeToTray) {
    if (tray) {
      try { tray.destroy(); } catch (e) {}
      tray = null;
    }
    app.quit();
  }
});
