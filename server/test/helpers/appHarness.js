// Starts the real app from src/app.js (session, auth and every router) on a fresh database,
// with a bootstrap admin, and returns a cookie-keeping `call(method, path, body)` client.
const crypto = require('crypto');
const path = require('path');
const { openFreshDb } = require('./queueHarness');

const SRC = path.join(__dirname, '..', '..', 'src');
// Generated per run rather than written out, so no credential-looking literals live in the repo.
const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');

async function startApp(t, appOptions = {}) {
  const { db } = openFreshDb(t);
  const auth = require(path.join(SRC, 'auth'));
  const savedPassword = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = ADMIN_PASSWORD;
  const log = console.log;
  console.log = () => {};
  try {
    auth.ensureBootstrapAdmin();
  } finally {
    console.log = log;
    if (savedPassword === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = savedPassword;
  }
  const { createRepository } = require(path.join(SRC, 'services', 'watch', 'repository'));
  const { createApp } = require(path.join(SRC, 'app'));
  const { app } = createApp({
    watchRepository: createRepository(db),
    watchService: {},
    checkAllWatches: async () => {},
    ...appOptions,
  });
  const server = await new Promise((resolve) => { const srv = app.listen(0, () => resolve(srv)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  async function call(method, p, body) {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, body: json, headers: res.headers };
  }
  return { db, call, base };
}

async function signedInApp(t, appOptions) {
  const app = await startApp(t, appOptions);
  const res = await app.call('POST', '/api/auth/login', { username: 'admin', password: ADMIN_PASSWORD });
  if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
  return app;
}

module.exports = { startApp, signedInApp, ADMIN_PASSWORD, SRC };
