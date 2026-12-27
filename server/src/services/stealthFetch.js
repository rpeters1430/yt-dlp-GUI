const { spawn } = require('child_process');
const path = require('path');

const PY_SCRIPT = path.join(__dirname, 'stealthFetch.py');
const DEFAULT_SOLVER_TIMEOUT_MS = 120000;
const SOLVER_RESPONSE_GRACE_MS = 30000;

async function solveWithFlareSolverr(solverUrl, targetUrl, cookies, { signal, timeoutMs = DEFAULT_SOLVER_TIMEOUT_MS } = {}) {
  const base = String(solverUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  if (!base) throw new Error('Solver URL is empty');
  const endpoint = `${base}/v1`;
  let targetHost = '';
  try { targetHost = new URL(targetUrl).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
  const payload = {
    cmd: 'request.get',
    url: targetUrl,
    maxTimeout: timeoutMs,
    cookies: (cookies || []).map((c) => {
      let domain = c.domain ? (c.domain.startsWith('.') ? c.domain : `.${c.domain}`) : undefined;
      if (!domain && targetHost) domain = `.${targetHost}`;
      return {
        name: c.name,
        value: c.value,
        domain,
        path: c.path || '/',
      };
    }),
  };
  const timeoutSignal = AbortSignal.timeout(timeoutMs + SOLVER_RESPONSE_GRACE_MS);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  });
  // A failed solve is an HTTP 500 whose JSON says what went wrong.
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.message || `Solver error: HTTP ${res.status}`);
  if (!data) throw new Error('Solver answered with something other than JSON');
  if (data.status !== 'ok' || !data.solution?.response) {
    throw new Error(data.message || 'Solver challenge solving failed');
  }
  const solutionStatus = Number(data.solution.status ?? 200);
  if (!Number.isFinite(solutionStatus) || solutionStatus < 200 || solutionStatus >= 300) {
    throw new Error(`Solver challenge remained blocked (HTTP ${data.solution.status ?? 'unknown'})`);
  }
  return {
    url: data.solution.url || targetUrl,
    html: data.solution.response,
    cookies: data.solution.cookies || [],
    userAgent: typeof data.solution.userAgent === 'string' ? data.solution.userAgent : '',
    status: solutionStatus,
  };
}

// `proxy` ({ url, caFile }) routes the request through the Solverr MITM proxy, trusting its CA.
function fetchWithCurlCffi(targetUrl, { headers = {}, cookies = [], signal, timeout = 25, proxy = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    // The container only has python3; PYTHON_BIN is the same override audio tagging uses.
    const python = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');
    const py = spawn(python, [PY_SCRIPT], { windowsHide: true });
    const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(arg);
    };
    const timer = setTimeout(() => {
      try { py.kill(); } catch (_) {}
      finish(reject, new Error(`curl_cffi timed out after ${timeout + 15}s`));
    }, (timeout + 15) * 1000);
    timer.unref?.();
    const onAbort = () => {
      try { py.kill(); } catch (_) {}
      finish(reject, signal.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    py.stdout.on('data', (d) => {
      stdout += d;
      if (Buffer.byteLength(stdout) > MAX_OUTPUT_BYTES) {
        try { py.kill(); } catch (_) {}
        finish(reject, new Error('curl_cffi output exceeded 10 MB limit'));
      }
    });
    py.stderr.on('data', (d) => {
      if (stderr.length < 65536) stderr += d;
    });

    py.on('error', (err) => {
      finish(reject, new Error(`Failed to spawn python for curl_cffi: ${err.message}`));
    });

    py.on('close', (code) => {
      if (code !== 0) {
        return finish(reject, new Error(stderr.trim() || `curl_cffi exited with code ${code}`));
      }
      try {
        const result = JSON.parse(stdout);
        finish(resolve, result);
      } catch (err) {
        finish(reject, new Error(`Invalid JSON from curl_cffi: ${stdout.slice(0, 200)}`));
      }
    });

    // Without a listener a write to a process that failed to start would take the server down.
    py.stdin.on('error', () => {});
    py.stdin.write(JSON.stringify({
      url: targetUrl,
      headers,
      cookies,
      timeout,
      ...(proxy?.url ? { proxy: proxy.url, ca_file: proxy.caFile } : {}),
    }));
    py.stdin.end();
  });
}

async function testSolverConnection(rawUrl) {
  const base = String(rawUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  if (!base) return { ok: false, message: 'No URL provided' };
  try {
    const healthUrl = `${base}/health`;
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(4000) });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      return { ok: true, message: `Connected to Solverr (${data?.version || 'active'})` };
    }
  } catch { /* try /v1 */ }
  try {
    const endpoint = `${base}/v1`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd: 'sessions.list' }),
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data?.status === 'ok') return { ok: true, message: `Connected to FlareSolverr (${data.version || 'v1'})` };
    }
  } catch (err) {
    return { ok: false, message: `Could not reach solver: ${err.message}` };
  }
  return { ok: false, message: `Solver at ${base} did not respond with OK status` };
}

module.exports = {
  solveWithFlareSolverr,
  fetchWithCurlCffi,
  testSolverConnection,
};
