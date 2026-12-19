// The forum browser's decisions, with the browser process itself faked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { openFreshDb } = require('../helpers/queueHarness');

const SRC = path.join(__dirname, '..', '..', 'src');
const HOST = 'forum.example';
const URL_1 = `https://${HOST}/threads/t.1/`;
const CHALLENGE = '<html><head><title>DDoS-Guard</title></head></html>';
const page = (loggedIn, body = '') => `<html id="XF" data-logged-in="${loggedIn}"><head><title>T</title></head><body>${body}</body></html>`;
const post = (link) => page(true, `<article class="message--post" data-author="a" data-content="post-1"><a href="${link}">x</a></article>`);
const anyUrl = async () => {};

function load(t) {
  const tmp = openFreshDb(t);
  const previous = { dir: process.env.CONFIG_DIR, bin: process.env.FORUM_BROWSER_BIN };
  process.env.CONFIG_DIR = tmp.dir;
  // Only has to exist: every browser in here is a fake.
  process.env.FORUM_BROWSER_BIN = process.execPath;
  const forumBrowser = require(path.join(SRC, 'services', 'forumBrowser'));
  const linkGrabber = require(path.join(SRC, 'services', 'linkGrabber'));
  const { CRAWLER_COOKIES_FILE } = require(path.join(SRC, 'services', 'ytdlpPaths'));
  t.after(() => {
    for (const [key, value] of [['CONFIG_DIR', previous.dir], ['FORUM_BROWSER_BIN', previous.bin]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { forumBrowser, linkGrabber, CRAWLER_COOKIES_FILE, dir: tmp.dir };
}

// Stands in for launch(): answers each look with the next html (the last one repeats).
function fakeBrowser(htmls) {
  const cookies = [
    { name: '__ddg1', value: 'new', domain: `.${HOST}`, path: '/', expires: -1 },
    { name: 'abc_user', value: 'me', domain: HOST, path: '/', expires: 4e9 },
  ];
  const log = { launches: 0, closes: 0 };
  const launchImpl = async () => {
    log.launches++;
    let url = URL_1;
    let i = 0;
    let closed = false;
    return {
      cdp: new EventEmitter(),
      sessionId: 's',
      userAgent: 'Browser/1',
      page: async (method, params) => {
        if (method === 'Page.navigate') { url = params.url; return {}; }
        if (method === 'Network.getCookies') return { cookies };
        if (method === 'Runtime.evaluate') return { result: { value: { url, ready: true, html: htmls[Math.min(i++, htmls.length - 1)] } } };
        return {};
      },
      close: async () => {
        if (!closed) log.closes++;
        closed = true;
      },
    };
  };
  return { launchImpl, log };
}

function saveCookies(file, value) {
  fs.writeFileSync(file, [['__ddg1', value], ['abc_user', 'me'], ['abc_csrf', 'x']]
    .map(([name, v]) => `${HOST}\tFALSE\t/\tTRUE\t0\t${name}\t${v}`).join('\n'));
}

function challengeResponse() {
  const headers = new Headers({ 'content-type': 'text/html', server: 'ddos-guard' });
  headers.append('set-cookie', `__ddg1=unverified; Domain=${HOST}; Path=/`);
  return new Response(CHALLENGE, { status: 403, headers });
}

function threadResponse() {
  return new Response(post('https://gofile.io/d/1'), { headers: { 'content-type': 'text/html' } });
}

// Serves the thread only to the bot-check cookie the fake browser earns.
function guardedSite() {
  const seen = [];
  return {
    seen,
    fetchImpl: async (_url, { headers }) => {
      seen.push(headers);
      return /__ddg1=new/.test(headers.Cookie || '') ? threadResponse() : challengeResponse();
    },
  };
}

test('the browser is started only when the saved cookies are refused, and closed after', async (t) => {
  const { forumBrowser, linkGrabber, CRAWLER_COOKIES_FILE } = load(t);
  const { launchImpl, log } = fakeBrowser([CHALLENGE, post('https://gofile.io/d/1')]);
  const site = guardedSite();
  const run = () => linkGrabber.crawl({
    url: URL_1, mode: 'single', useSavedCookies: true, ignoreHistory: true, delayMs: 0, assertUrl: anyUrl,
    fetchImpl: site.fetchImpl, browser: forumBrowser.createLease({ launchImpl, assertUrl: anyUrl }),
  });

  saveCookies(CRAWLER_COOKIES_FILE, 'new');
  assert.equal((await run()).links.length, 1);
  assert.equal(log.launches, 0);

  saveCookies(CRAWLER_COOKIES_FILE, 'old');
  assert.equal((await run()).links.length, 1);
  assert.deepEqual([log.launches, log.closes], [1, 1]);
  assert.equal(forumBrowser.status().running, null);

  // The next crawl uses what it saved, with the User-Agent those cookies were issued to.
  await run();
  assert.equal(log.launches, 1);
  assert.equal(site.seen.at(-1)['User-Agent'], 'Browser/1');
});

test('cookies uploaded after the browser saved its own are used instead', async (t) => {
  const { forumBrowser, linkGrabber, CRAWLER_COOKIES_FILE } = load(t);
  forumBrowser.save(HOST, { cookies: [{ domain: HOST, path: '/', secure: true, expiry: 0, name: 'abc_user', value: 'browser' }], userAgent: 'x' });
  saveCookies(CRAWLER_COOKIES_FILE, 'old');
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(CRAWLER_COOKIES_FILE, past, past);
  assert.deepEqual(linkGrabber.savedCookiesFor(HOST).map((c) => c.value), ['browser']);
  const later = new Date(Date.now() + 60000);
  fs.utimesSync(CRAWLER_COOKIES_FILE, later, later);
  assert.deepEqual(linkGrabber.savedCookiesFor(HOST).map((c) => c.value), ['old', 'me', 'x']);
});

test('cookies never reach another forum, and a guest crawl never starts the browser', async (t) => {
  const { forumBrowser, linkGrabber } = load(t);
  forumBrowser.save(HOST, { cookies: [{ domain: HOST, path: '/', secure: true, expiry: 0, name: 'abc_user', value: 'me' }], userAgent: 'x' });
  assert.deepEqual(linkGrabber.savedCookiesFor('other.example'), []);
  const { launchImpl, log } = fakeBrowser([post('https://gofile.io/d/1')]);
  await assert.rejects(linkGrabber.crawl({
    url: URL_1, mode: 'single', useSavedCookies: false, delayMs: 0, assertUrl: anyUrl,
    fetchImpl: guardedSite().fetchImpl, browser: forumBrowser.createLease({ launchImpl, assertUrl: anyUrl }),
  }), /DDoS-Guard check/);
  assert.equal(log.launches, 0);
});

test('a forum that wants a person is left alone until someone logs in', async (t) => {
  const { forumBrowser } = load(t);
  const { launchImpl, log } = fakeBrowser([page(false)]);
  const lease = forumBrowser.createLease({ launchImpl, assertUrl: anyUrl });
  await assert.rejects(lease.load(URL_1, { loginExpected: true }), /wants you to log in again/);
  assert.deepEqual([log.launches, log.closes], [1, 1]);
  assert.equal(forumBrowser.canRenew(HOST), false);
  assert.equal(forumBrowser.status().sites[0].needsLogin, true);
  forumBrowser.save(HOST, { cookies: [], userAgent: 'x' });
  assert.equal(forumBrowser.canRenew(HOST), true);
});

test('a challenge\'s own cookies do not replace the saved ones', async (t) => {
  const { linkGrabber, CRAWLER_COOKIES_FILE } = load(t);
  saveCookies(CRAWLER_COOKIES_FILE, 'mine');
  const sent = [];
  // Refused on the direct route, then asked again through the proxy.
  await linkGrabber.crawl({
    url: URL_1, mode: 'single', useSavedCookies: true, ignoreHistory: true, delayMs: 0, assertUrl: anyUrl,
    directImpl: async (_url, { headers }) => { sent.push(headers.Cookie); return challengeResponse(); },
    fetchImpl: async (_url, { headers }) => { sent.push(headers.Cookie); return threadResponse(); },
  });
  assert.equal(sent.length, 2);
  assert.match(sent[0], /__ddg1=mine/);
  assert.equal(sent[1], sent[0]);
});

test('logging in by hand saves the cookies, closes the browser and says so', async (t) => {
  const { forumBrowser } = load(t);
  const { launchImpl, log } = fakeBrowser([page(false), page(true)]);
  const signedIn = [];
  forumBrowser.events.on('signedIn', (host) => signedIn.push(host));
  const outcome = await new Promise((resolve, reject) => {
    forumBrowser.openLogin(URL_1, { launchImpl, assertUrl: anyUrl, onEnd: resolve }).catch(reject);
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual([log.launches, log.closes], [1, 1]);
  assert.deepEqual(signedIn, [HOST]);
  assert.equal(forumBrowser.savedFor(HOST).cookies.length, 2);
  assert.equal(forumBrowser.status().running, null);
});

for (const way of ['disconnect', 'forum-browser:cancel']) test(`${way} closes the browser, even while it starts`, async (t) => {
  const { forumBrowser } = load(t);
  const { launchImpl, log } = fakeBrowser([page(false)]);
  const incoming = new EventEmitter();
  const outgoing = new EventEmitter();
  const socket = { connected: true, on: (event, fn) => incoming.on(event, fn), emit: (...args) => outgoing.emit(...args), volatile: { emit() {} } };
  forumBrowser.attach(socket, { open: (url, opts) => forumBrowser.openLogin(url, { ...opts, launchImpl, assertUrl: anyUrl }) });
  const ended = new Promise((resolve) => { outgoing.once('forum-browser:end', resolve); });
  incoming.emit('forum-browser:open', { url: URL_1 });
  incoming.emit(way);
  assert.equal((await ended).ok, false);
  assert.equal(log.launches, log.closes);
  assert.equal(forumBrowser.status().running, null);
});

test('only mouse, keyboard and text reach the page', (t) => {
  const { forumBrowser } = load(t);
  assert.equal(forumBrowser.inputCommand({ kind: 'Page.navigate', url: 'file:///etc/passwd' }), null);
  assert.equal(forumBrowser.inputCommand({ kind: 'mouse', type: 'somethingElse' }), null);
  const [method, params] = forumBrowser.inputCommand({ kind: 'key', type: 'keyDown', key: 'a', text: 'a', commands: ['paste'] });
  assert.equal(method, 'Input.dispatchKeyEvent');
  assert.equal(params.commands, undefined);
});

test('a saved login can be forgotten, profile included', (t) => {
  const { forumBrowser, dir } = load(t);
  forumBrowser.save(HOST, { cookies: [{ domain: HOST, name: 'a', value: 'b', path: '/' }], userAgent: 'x' });
  const profile = path.join(dir, 'forum-browser');
  fs.mkdirSync(profile);
  assert.equal(forumBrowser.forget('never.example'), false);
  assert.equal(forumBrowser.forget(HOST), true);
  assert.equal(forumBrowser.savedFor(HOST), null);
  assert.equal(fs.existsSync(profile), false);
});

test('after a login, only that forum\'s failing watches are checked', async (t) => {
  load(t);
  const watches = require(path.join(SRC, 'services', 'linkGrabberWatches'));
  const db = require(path.join(SRC, 'db'));
  const add = (url, error) => {
    const { id } = watches.createWatch({ url });
    db.prepare('UPDATE linkgrabber_watches SET last_error = ? WHERE id = ?').run(error, id);
    return id;
  };
  const failing = add(URL_1, 'DDoS-Guard check');
  add(`https://${HOST}/threads/t.2/`, null);
  add('https://other.example/threads/t.3/', 'DDoS-Guard check');
  const checked = [];
  await watches.recheckHost(HOST, { check: async (id) => { checked.push(id); } });
  assert.deepEqual(checked, [failing]);
});

test('expired login cookies on a guest page fail with Forum logins instead of returning guest HTML', async (t) => {
  const { forumBrowser, linkGrabber, CRAWLER_COOKIES_FILE } = load(t);
  saveCookies(CRAWLER_COOKIES_FILE, 'new');
  const { launchImpl, log } = fakeBrowser([page(false)]);
  const run = () => linkGrabber.crawl({
    url: URL_1, mode: 'single', useSavedCookies: true, ignoreHistory: true, delayMs: 0, assertUrl: anyUrl,
    fetchImpl: async () => new Response(page(false), { headers: { 'content-type': 'text/html' } }),
    browser: forumBrowser.createLease({ launchImpl, assertUrl: anyUrl }),
  });

  await assert.rejects(run(), /Forum logins/);
  assert.equal(log.launches, 1);
  assert.equal(forumBrowser.needsLogin.has(HOST), true);

  // Subsequent crawl while waiting for login also fails with Forum logins without relaunching.
  await assert.rejects(run(), /Forum logins/);
  assert.equal(log.launches, 1);
});

test('uploading fresh crawler cookies clears needsLogin and seedLogin overwrites stale profile cookies', async (t) => {
  const { forumBrowser, linkGrabber } = load(t);
  forumBrowser.needsLogin.set(HOST, Date.now());
  assert.equal(forumBrowser.canRenew(HOST), false);

  linkGrabber.saveCrawlerCookies(`${HOST}\tFALSE\t/\tTRUE\t0\txf_user\tfresh_token`);
  assert.equal(forumBrowser.needsLogin.has(HOST), false);
  assert.equal(forumBrowser.canRenew(HOST), true);

  const setCalls = [];
  const launchImpl = async () => ({
    cdp: new EventEmitter(),
    sessionId: 's',
    userAgent: 'Browser/1',
    page: async (method, params) => {
      if (method === 'Network.getCookies') {
        return { cookies: [{ name: 'xf_user', value: 'stale_token', domain: HOST, path: '/' }] };
      }
      if (method === 'Network.setCookie') {
        setCalls.push(params);
        return {};
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: { url: URL_1, ready: true, html: post('https://gofile.io/d/1') } } };
      }
      return {};
    },
    close: async () => {},
  });

  const lease = forumBrowser.createLease({ launchImpl, assertUrl: anyUrl });
  await lease.load(URL_1, {
    loginExpected: true,
    seedCookies: [{ name: 'xf_user', value: 'fresh_token', domain: HOST, path: '/', secure: true, expiry: 0 }],
  });
  assert.equal(setCalls.some((c) => c.name === 'xf_user' && c.value === 'fresh_token'), true);
});

test('openLogin finish captures cookies from the redirected page URL', async (t) => {
  const { forumBrowser } = load(t);
  const getCookiesUrls = [];
  const redirected = `https://www.${HOST}/threads/t.1/`;
  const launchImpl = async () => ({
    cdp: new EventEmitter(),
    sessionId: 's',
    userAgent: 'Browser/1',
    page: async (method, params) => {
      if (method === 'Network.getCookies') {
        getCookiesUrls.push(params.urls);
        return { cookies: [{ name: 'xf_user', value: 'me', domain: `www.${HOST}`, path: '/', expires: 4e9 }] };
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: { url: redirected, ready: true, html: page(true) } } };
      }
      return {};
    },
    close: async () => {},
  });

  const outcome = await new Promise((resolve, reject) => {
    forumBrowser.openLogin(URL_1, { launchImpl, assertUrl: anyUrl, onEnd: resolve }).catch(reject);
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(getCookiesUrls[0], [URL_1, redirected]);
});

test('renewInBrowser runs when useSavedCookies is true even with no prior cookies for that host', async (t) => {
  const { forumBrowser, linkGrabber } = load(t);
  const { launchImpl, log } = fakeBrowser([post('https://gofile.io/d/1')]);
  const res = await linkGrabber.crawl({
    url: URL_1, mode: 'single', useSavedCookies: true, ignoreHistory: true, delayMs: 0, assertUrl: anyUrl,
    fetchImpl: guardedSite().fetchImpl,
    browser: forumBrowser.createLease({ launchImpl, assertUrl: anyUrl }),
  });
  assert.equal(res.links.length, 1);
  assert.equal(log.launches, 1);
});

test('openLogin reports navigation failures instead of hanging on a blank view', async (t) => {
  const { forumBrowser } = load(t);
  const launchImpl = async () => ({
    cdp: new EventEmitter(),
    sessionId: 's',
    userAgent: 'Browser/1',
    page: async (method) => {
      if (method === 'Page.navigate') return { errorText: 'net::ERR_NAME_NOT_RESOLVED' };
      return {};
    },
    close: async () => {},
  });

  const outcome = await new Promise((resolve, reject) => {
    forumBrowser.openLogin(URL_1, { launchImpl, assertUrl: anyUrl, onEnd: resolve }).catch(reject);
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /ERR_NAME_NOT_RESOLVED/);
  assert.equal(forumBrowser.status().running, null);
});
