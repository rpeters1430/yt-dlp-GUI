// A real browser for forums behind a login or bot check. It runs only while it's needed: when a
// crawl's saved cookies are refused it loads the page with its own saved profile, keeps the new
// cookies and User-Agent, and exits. When the forum wants a person, someone opens it from the
// Link grabber page, signs in on a live view of it, and it exits again.
//
// One browser at a time. It is driven over a pipe (no debugging port), and the live view goes
// only to the signed-in socket that opened it.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { CONFIG_DIR } = require('./ytdlpPaths');
const ytdlp = require('./ytdlp');

const PROFILE_DIR = path.join(CONFIG_DIR, 'forum-browser');
const STORE_FILE = path.join(CONFIG_DIR, 'forum_browser_cookies.json');
const VIEWPORT = { width: 1280, height: 800 };
const START_TIMEOUT_MS = 60000;
const COMMAND_TIMEOUT_MS = 30000;
const RENEW_TIMEOUT_MS = 60000;
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const POLL_MS = 1000;
// After the forum asked for a person, crawls don't start the browser again for this long.
const NEEDS_LOGIN_WAIT_MS = 6 * 60 * 60 * 1000;
const CLOSE_GRACE_MS = 5000;

// A challenge page recognised from its HTML alone.
const CHALLENGE_HTML = /<title>\s*(?:Just a moment|DDoS-Guard)/i;
// Cookies tied to the connection and browser that passed a bot check; useless in another one.
const BOT_CHECK_COOKIE = /^(?:__ddg|ddg_|cf_|__cf)/i;

const BINARIES = {
  linux: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'],
  win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
};

const events = new EventEmitter();
// host -> when the forum last wanted a person
const needsLogin = new Map();
// { mode: 'auto' | 'login', host } while a browser runs
let current = null;
// Tail of the queue of runs, so two crawls never share the profile.
let turn = Promise.resolve();

class NeedsLoginError extends Error {}

function binary() {
  if (process.env.FORUM_BROWSER === '0') return null;
  if (process.env.FORUM_BROWSER_BIN) return fs.existsSync(process.env.FORUM_BROWSER_BIN) ? process.env.FORUM_BROWSER_BIN : null;
  return (BINARIES[process.platform] || []).find((p) => fs.existsSync(p)) || null;
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// --- saved cookies -----------------------------------------------------------------------

function readStore() {
  try {
    const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeStore(store) {
  fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
  // Replaced whole, so a restart half way through a write can't lose every login.
  const temp = `${STORE_FILE}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(store), { mode: 0o600 });
  fs.renameSync(temp, STORE_FILE);
}

// { cookies, userAgent, savedAt } for the forum, or null.
function savedFor(host) {
  const entry = readStore()[String(host || '').toLowerCase().replace(/^www\./, '')];
  return entry && Array.isArray(entry.cookies) && entry.cookies.length ? entry : null;
}

function save(host, captured) {
  const store = readStore();
  store[host] = { cookies: captured.cookies, userAgent: captured.userAgent, savedAt: Date.now() };
  writeStore(store);
  needsLogin.delete(host);
  events.emit('renewed', host);
}

function status() {
  const store = readStore();
  const hosts = new Set([...Object.keys(store), ...needsLogin.keys()]);
  return {
    available: Boolean(binary()),
    running: current ? { mode: current.mode, host: current.host } : null,
    sites: [...hosts].sort().map((host) => ({
      host, savedAt: store[host]?.savedAt || null, cookieCount: store[host]?.cookies?.length || 0, needsLogin: needsLogin.has(host),
    })),
  };
}

function clearNeedsLogin(domains = []) {
  let removed = false;
  for (const d of domains) {
    const host = String(d || '').toLowerCase().replace(/^\./, '').replace(/^www\./, '');
    if (host && needsLogin.delete(host)) removed = true;
  }
  if (removed) changed();
  return removed;
}

function changed() {
  events.emit('status', status());
}

// Forgets a forum's login. The profile goes too, since it holds the same login; the other
// forums' saved cookies go back into the next profile.
function forget(host) {
  if (current) throw new Error('The forum browser is running; close it first');
  const store = readStore();
  if (!store[host] && !needsLogin.has(host)) return false;
  delete store[host];
  writeStore(store);
  needsLogin.delete(host);
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  changed();
  return true;
}

// --- the browser process -----------------------------------------------------------------

// Chrome DevTools Protocol over the --remote-debugging-pipe file descriptors: JSON messages,
// each ended by a NUL.
class Cdp extends EventEmitter {
  constructor(input, output) {
    super();
    this.input = input;
    this.nextId = 1;
    this.pending = new Map();
    let buffered = [];
    output.on('data', (chunk) => {
      let start = 0;
      for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
        buffered.push(chunk.subarray(start, end));
        this.receive(Buffer.concat(buffered).toString('utf8'));
        buffered = [];
        start = end + 1;
      }
      if (start < chunk.length) buffered.push(chunk.subarray(start));
    });
    output.on('error', () => {});
    input.on('error', () => {});
  }

  receive(text) {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (!message.id) {
      this.emit(message.method, message.params || {}, message.sessionId);
      return;
    }
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.error) waiting.reject(new Error(message.error.message));
    else waiting.resolve(message.result);
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = COMMAND_TIMEOUT_MS) {
    if (this.closed) return Promise.reject(new Error('The forum browser closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The forum browser did not answer (${method})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  close() {
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('The forum browser closed'));
    }
    this.pending.clear();
  }
}

// A virtual screen for the browser to draw on; it isn't run headless. Resolves to { display, stop }.
function startScreen() {
  return new Promise((resolve, reject) => {
    const proc = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', `${VIEWPORT.width}x${VIEWPORT.height + 120}x24`, '-nolisten', 'tcp', '-noreset'], {
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    });
    let number = '';
    let problem = '';
    const stop = () => { try { proc.kill('SIGKILL'); } catch { /* gone */ } };
    const timer = setTimeout(() => { stop(); reject(new Error('Could not start the forum browser: no virtual screen within 15s')); }, 15000);
    proc.stderr.on('data', (d) => { problem = (problem + d).slice(-500); });
    proc.stdio[3].on('data', (d) => {
      number += d;
      if (!number.includes('\n')) return;
      clearTimeout(timer);
      resolve({ display: `:${number.trim()}`, stop });
    });
    proc.on('error', (err) => { clearTimeout(timer); reject(new Error(`Could not start Xvfb: ${err.message}`)); });
    proc.on('exit', () => { clearTimeout(timer); reject(new Error(`Xvfb exited: ${problem.trim() || 'no message'}`)); });
  });
}

// Left behind by a container that was stopped mid-run, these stop Chromium from starting. Only
// one browser runs at a time, so whatever is here is stale.
function clearProfileLocks() {
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    fs.rmSync(path.join(PROFILE_DIR, name), { force: true });
  }
}

// Starts the browser with one blank page. `close()` is safe to call more than once.
async function launch({ assertUrl = ytdlp.assertPublicUrlResolved } = {}) {
  const bin = binary();
  if (!bin) throw new Error('No browser is installed for forum logins');
  fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
  clearProfileLocks();
  const linux = process.platform === 'linux';
  const screen = linux ? await startScreen() : null;
  // Pages from the internet run in here, so on the server it gets none of the app's own
  // environment (passwords, API keys).
  const env = linux
    ? { PATH: process.env.PATH, HOME: PROFILE_DIR, DISPLAY: screen.display, LANG: 'en_US.UTF-8', ...(process.env.TZ ? { TZ: process.env.TZ } : {}) }
    : process.env;
  const proc = spawn(bin, [
    '--remote-debugging-pipe',
    `--user-data-dir=${PROFILE_DIR}`,
    `--window-size=${VIEWPORT.width},${VIEWPORT.height + 120}`,
    '--window-position=0,0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--password-store=basic',
    '--mute-audio',
    // A window nobody can see must keep drawing: the live view is made from what it draws.
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    '--lang=en-US',
    // Docker's default seccomp profile blocks the namespaces Chromium's sandbox needs.
    ...(linux && process.env.FORUM_BROWSER_SANDBOX !== '1' ? ['--no-sandbox'] : []),
    'about:blank',
  ], { env, detached: linux, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });

  let problem = '';
  proc.stderr.on('data', (d) => { problem = (problem + d).slice(-500); });
  const cdp = new Cdp(proc.stdio[3], proc.stdio[4]);
  const exited = new Promise((resolve) => {
    proc.once('error', (err) => { problem = err.message; resolve(); });
    proc.once('exit', resolve);
  });
  exited.then(() => {
    cdp.close();
    screen?.stop();
  });

  let closing = null;
  const close = () => {
    closing ||= (async () => {
      // A clean exit is what writes the cookies to the profile.
      await cdp.send('Browser.close', {}, undefined, CLOSE_GRACE_MS).catch(() => {});
      await Promise.race([exited, delay(CLOSE_GRACE_MS)]);
      if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
        try { process.kill(linux ? -proc.pid : proc.pid, 'SIGKILL'); } catch { /* gone */ }
      }
      screen?.stop();
    })();
    return closing;
  };

  try {
    const { userAgent } = await cdp.send('Browser.getVersion', {}, undefined, START_TIMEOUT_MS);
    const { targetInfos } = await cdp.send('Target.getTargets');
    const target = targetInfos.find((t) => t.type === 'page');
    const targetId = target ? target.targetId : (await cdp.send('Target.createTarget', { url: 'about:blank' })).targetId;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params, timeoutMs) => cdp.send(method, params, sessionId, timeoutMs);
    await page('Page.enable');
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' });
    // Pop-ups (ads, mostly) have nowhere to be shown.
    cdp.on('Target.targetCreated', ({ targetInfo }) => {
      if (targetInfo.type === 'page' && targetInfo.targetId !== targetId) cdp.send('Target.closeTarget', { targetId: targetInfo.targetId }).catch(() => {});
    });
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    // The page may be sent anywhere by a redirect or a link, but not into the local network.
    cdp.on('Page.frameNavigated', ({ frame }, session) => {
      if (session !== sessionId || frame.parentId || !/^https?:/i.test(frame.url)) return;
      assertUrl(frame.url).catch(() => page('Page.navigate', { url: 'about:blank' }).catch(() => {}));
    });
    // An unanswered alert() would freeze the page.
    cdp.on('Page.javascriptDialogOpening', (_params, session) => {
      if (session === sessionId) page('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    });
    return { cdp, page, sessionId, userAgent, close, exited };
  } catch (err) {
    await close();
    throw new Error(`Could not start the forum browser: ${err.message}${problem.trim() ? ` (${problem.trim().split('\n').pop()})` : ''}`, { cause: err });
  }
}

// --- reading pages -----------------------------------------------------------------------

// What the browser shows: 'loading', 'challenge', 'login', 'guest' or 'ok'. XenForo says on <html>
// which page it is and whether anyone is signed in; for other forums anything loaded is 'ok'.
function pageState(html, ready) {
  if (CHALLENGE_HTML.test(html)) return 'challenge';
  if (!ready) return 'loading';
  if (/<html\b[^>]*\bdata-template=["']login["']/i.test(html)) return 'login';
  if (/<html\b[^>]*\bdata-logged-in=["']false["']/i.test(html)) return 'guest';
  return 'ok';
}

async function look(browser) {
  const { result } = await browser.page('Runtime.evaluate', {
    expression: '({ url: location.href, ready: document.readyState !== "loading", html: document.documentElement.outerHTML })',
    returnByValue: true,
  });
  const value = result?.value || { url: '', ready: false, html: '' };
  return { ...value, state: /^https?:/i.test(value.url) ? pageState(value.html, value.ready) : 'loading' };
}

async function capture(browser, seen, url) {
  const { cookies } = await browser.page('Network.getCookies', { urls: [...new Set([url, seen.url])] });
  return {
    url: seen.url,
    html: seen.html,
    userAgent: browser.userAgent,
    cookies: cookies.map((c) => ({
      domain: c.domain.toLowerCase(),
      path: c.path || '/',
      secure: Boolean(c.secure),
      expiry: c.expires > 0 ? Math.floor(c.expires) : 0,
      name: c.name,
      value: c.value,
    })),
  };
}

// Gives the profile the login cookies to start with. Bot-check cookies stay out: the browser
// earns its own. Any existing cookies for the same name/domain are overwritten so newly uploaded
// cookies replace stale ones in the profile.
async function seedLogin(browser, url, cookies) {
  const usable = (cookies || []).filter((c) => c.name && c.domain && !BOT_CHECK_COOKIE.test(c.name));
  if (!usable.length) return;
  const parsed = new URL(url);
  const pageHost = parsed.hostname.toLowerCase();
  for (const c of usable) {
    const cleanDomain = c.domain.replace(/^\./, '');
    const needsWildcard = c.domain.startsWith('.') || (cleanDomain !== pageHost && pageHost.endsWith(`.${cleanDomain}`));
    await browser.page('Network.setCookie', {
      name: c.name, value: c.value, path: c.path || '/', secure: Boolean(c.secure),
      url: `${parsed.protocol}//${cleanDomain}/`,
      ...(needsWildcard ? { domain: `.${cleanDomain}` } : {}),
      ...(c.expiry > 1 ? { expires: c.expiry } : {}),
    }).catch(() => {});
  }
}

// Waits for the page to get past the bot check on its own. Throws NeedsLoginError if it doesn't,
// or if the forum shows a guest page when `loginExpected`.
async function loadPage(browser, url, { loginExpected, signal, timeoutMs = RENEW_TIMEOUT_MS }) {
  const { errorText } = await browser.page('Page.navigate', { url });
  if (errorText) throw new Error(`The forum browser could not load ${hostOf(url)}: ${errorText}`);
  const deadline = Date.now() + timeoutMs;
  let state = 'loading';
  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason;
    await delay(POLL_MS);
    let seen;
    try {
      seen = await look(browser);
    } catch (err) {
      // Asked while the page was being replaced by the next one; anything else ends the run.
      if (browser.cdp.closed) throw err;
      continue;
    }
    state = seen.state;
    if (state === 'login' || (state === 'guest' && loginExpected)) break;
    if (state === 'ok' || state === 'guest') return capture(browser, seen, url);
  }
  const host = hostOf(url);
  if (state === 'challenge') throw new NeedsLoginError(`${host}'s bot check wants a person`);
  if (state === 'loading') throw new Error(`${host} did not load in the forum browser within ${Math.round(timeoutMs / 1000)}s`);
  throw new NeedsLoginError(`${host} wants you to log in again`);
}

// --- running it --------------------------------------------------------------------------

async function waitTurn(signal) {
  const before = turn;
  let release;
  turn = new Promise((resolve) => { release = resolve; });
  let onAbort;
  const aborted = signal && new Promise((_resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await (aborted ? Promise.race([before, aborted]) : before);
  } catch (err) {
    // Its place in the queue is held until the run before it ends.
    before.then(release);
    throw err;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
  return release;
}

// Whether a crawl may start the browser for this host now.
function canRenew(host) {
  if (!binary() || current?.mode === 'login') return false;
  const since = needsLogin.get(host);
  return !since || Date.now() - since >= NEEDS_LOGIN_WAIT_MS;
}

// A crawl's use of the browser. The first page it loads starts the browser, saves the cookies it
// ends up with and shuts it down again. If those are then refused on a later page, the site only
// accepts the browser itself: it's started once more and kept until close().
function createLease({ assertUrl, signal, launchImpl = launch } = {}) {
  let browser = null;
  let release = null;
  let loads = 0;

  async function stop() {
    const b = browser;
    const r = release;
    browser = null;
    release = null;
    if (b) await b.close();
    if (r) {
      current = null;
      r();
      changed();
    }
  }

  async function load(url, { loginExpected = false, seedCookies = [] } = {}) {
    const host = hostOf(url);
    if (assertUrl) await assertUrl(url);
    if (!browser) {
      release = await waitTurn(signal);
      current = { mode: 'auto', host };
      changed();
    }
    try {
      if (!browser) {
        console.log(`[forum-browser] starting for ${host}`);
        browser = await launchImpl({ assertUrl });
        await seedLogin(browser, url, seedCookies);
      }
      const captured = await loadPage(browser, url, { loginExpected, signal });
      save(hostOf(captured.url || url), captured);
      loads++;
      if (loads === 1) await stop();
      console.log(`[forum-browser] ${host}: ${captured.cookies.length} cookies saved${browser ? '' : ', browser closed'}`);
      return captured;
    } catch (err) {
      if (err instanceof NeedsLoginError) needsLogin.set(host, Date.now());
      await stop();
      throw err;
    }
  }

  return { load, close: stop, canRenew, get loads() { return loads; } };
}

// --- signing in by hand ------------------------------------------------------------------

const MOUSE_TYPES = new Set(['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel']);
const KEY_TYPES = new Set(['keyDown', 'keyUp', 'rawKeyDown']);
const BUTTONS = new Set(['none', 'left', 'middle', 'right']);
const number = (v, max) => Math.min(Math.max(Number(v) || 0, -max), max);

// What the viewer may do, rebuilt field by field so nothing else of the protocol is reachable.
function inputCommand(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.kind === 'mouse' && MOUSE_TYPES.has(input.type)) {
    return ['Input.dispatchMouseEvent', {
      type: input.type,
      x: number(input.x, 10000), y: number(input.y, 10000),
      button: BUTTONS.has(input.button) ? input.button : 'none',
      buttons: number(input.buttons, 7),
      clickCount: number(input.clickCount, 3),
      deltaX: number(input.deltaX, 5000), deltaY: number(input.deltaY, 5000),
    }];
  }
  if (input.kind === 'key' && KEY_TYPES.has(input.type)) {
    const text = typeof input.text === 'string' ? input.text.slice(0, 2) : '';
    return ['Input.dispatchKeyEvent', {
      type: input.type,
      key: String(input.key || '').slice(0, 32),
      code: String(input.code || '').slice(0, 32),
      windowsVirtualKeyCode: number(input.keyCode, 255),
      modifiers: number(input.modifiers, 15),
      ...(text && input.type === 'keyDown' ? { text } : {}),
    }];
  }
  if (input.kind === 'text' && typeof input.text === 'string') return ['Input.insertText', { text: input.text.slice(0, 1000) }];
  return null;
}

// Opens the browser for someone to sign in. `onFrame(dataBase64, size)` gets the picture, `onState`
// what it shows, `onEnd({ ok, message })` is called once. Ends by itself once signed in (XenForo),
// or on finish(), cancel() or after `timeoutMs`.
async function openLogin(url, {
  seedCookies = [], onFrame = () => {}, onState = () => {}, onEnd = () => {}, assertUrl = ytdlp.assertPublicUrlResolved, launchImpl = launch, timeoutMs = LOGIN_TIMEOUT_MS,
} = {}) {
  const host = hostOf(url);
  if (!host || !/^https?:/i.test(url)) throw new Error('A valid http(s) URL is required');
  if (!binary() && launchImpl === launch) throw new Error('No browser is installed for forum logins');
  if (current?.mode === 'login') throw new Error('The forum browser is already open');
  await assertUrl(url);
  const release = await waitTurn(AbortSignal.timeout(90000))
    .catch(() => { throw new Error('The forum browser is busy with a crawl; try again in a minute'); });

  let browser = null;
  let ended = false;
  let launching = null;
  async function end(outcome) {
    if (ended) return;
    ended = true;
    // One still starting has the profile open too: it's closed before the next may use it.
    const started = browser || await launching?.catch(() => null);
    if (started) await started.close();
    current = null;
    release();
    changed();
    onEnd(outcome);
  }
  current = { mode: 'login', host };
  changed();
  const session = {
    host,
    cancel: () => end({ ok: false, message: 'Closed without saving' }),
    async finish() {
      if (ended) return;
      if (!browser) throw new Error('The forum browser is still starting');
      const seen = await look(browser);
      if (seen.state === 'challenge' || seen.state === 'loading') throw new Error('The page is still on the bot check');
      // Whatever page it's on now: the cookies wanted are the forum's.
      const captured = await capture(browser, seen, url);
      if (ended) return;
      // Closed before the cookies are announced: crawls waiting for them use the same profile.
      await browser.close();
      save(host, captured);
      events.emit('signedIn', host);
      await end({ ok: true, message: `Saved the login for ${host}` });
    },
    input(message) {
      const command = !ended && browser && inputCommand(message);
      if (command) browser.page(...command).catch(() => {});
    },
  };

  (async () => {
    launching = launchImpl({ assertUrl });
    const started = await launching;
    if (ended) return;
    browser = started;
    let finishing = false;
    browser.exited?.then(() => { if (!finishing) end({ ok: false, message: 'The forum browser closed unexpectedly' }); });
    const finish = session.finish;
    session.finish = async () => {
      if (finishing) return;
      finishing = true;
      try { await finish(); } catch (err) { finishing = false; throw err; }
    };
    await seedLogin(browser, url, seedCookies);
    browser.cdp.on('Page.screencastFrame', ({ data, metadata, sessionId: frameId }, from) => {
      if (from !== browser.sessionId) return;
      browser.page('Page.screencastFrameAck', { sessionId: frameId }).catch(() => {});
      if (!ended) onFrame(data, { width: metadata.deviceWidth, height: metadata.deviceHeight });
    });
    await browser.page('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height });
    const { errorText } = await browser.page('Page.navigate', { url });
    if (errorText) {
      await end({ ok: false, message: `The forum browser could not load ${host}: ${errorText}` });
      return;
    }
    const deadline = Date.now() + timeoutMs;
    while (!ended && !finishing) {
      if (Date.now() > deadline) { await end({ ok: false, message: 'Closed: nobody signed in in time' }); return; }
      await delay(POLL_MS);
      const seen = await look(browser).catch(() => null);
      if (ended || finishing || !seen) continue;
      onState({ state: seen.state, url: seen.url });
      if (seen.state === 'ok' && hostOf(seen.url) === host && /<html\b[^>]*\bdata-logged-in=["']true["']/i.test(seen.html)) {
        await session.finish().catch(() => {});
      }
    }
  })().catch((err) => end({ ok: false, message: err.message }));
  return session;
}

// The live view for one signed-in socket. Closing the tab closes the browser.
function attach(socket, { seedCookiesFor = () => [], open = openLogin } = {}) {
  let session = null;
  let opening = false;
  // Closed (or the tab was) while it was still being opened.
  let unwanted = false;
  const reply = (fn) => async (payload, ack) => {
    const answer = typeof ack === 'function' ? ack : () => {};
    try {
      await fn(payload);
      answer({ ok: true });
    } catch (err) {
      answer({ ok: false, error: err.message });
    }
  };
  socket.on('forum-browser:open', reply(async (payload) => {
    if (session || opening) throw new Error('The forum browser is already open');
    opening = true;
    unwanted = !socket.connected;
    let over = false;
    try {
      const url = String(payload?.url || '');
      const opened = await open(url, {
        seedCookies: seedCookiesFor(hostOf(url)),
        // A slow viewer skips frames instead of falling behind.
        onFrame: (data, size) => socket.volatile.emit('forum-browser:frame', { data, ...size }),
        onState: (state) => socket.emit('forum-browser:state', state),
        onEnd: (outcome) => { over = true; session = null; socket.emit('forum-browser:end', outcome); },
      });
      if (!over) session = opened;
      if (unwanted) await opened.cancel();
    } finally {
      opening = false;
    }
  }));
  socket.on('forum-browser:finish', reply(async () => { if (session) await session.finish(); }));
  socket.on('forum-browser:cancel', reply(async () => { unwanted = true; if (session) await session.cancel(); }));
  socket.on('forum-browser:input', (message) => session?.input(message));
  socket.on('disconnect', () => { unwanted = true; session?.cancel(); });
}

module.exports = {
  CHALLENGE_HTML,
  NeedsLoginError,
  events,
  status,
  savedFor,
  save,
  forget,
  clearNeedsLogin,
  canRenew,
  createLease,
  openLogin,
  attach,
  // exported for tests
  pageState,
  inputCommand,
  needsLogin,
  launch,
};
