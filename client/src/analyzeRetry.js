// Analyze holds one request open while yt-dlp probes the link, which can take a minute or
// more. On a phone that request is often cut before the answer arrives: the screen locks,
// the browser is backgrounded to copy another link, Wi-Fi hands over to mobile data, or a
// VPN/proxy drops an idle connection. The server keeps probing regardless, and a repeated
// request joins that probe or reuses its result, so a retry is cheap and usually finishes it.

export const NETWORK_RETRY_DELAYS_MS = [1000, 3000, 6000, 10000];

export function isNetworkError(err) {
  return !!(err && err.network);
}

// Resolves at once while the page is visible, else when it becomes visible again: a request
// sent from a hidden tab would most likely be cut again.
export function whenVisible(doc = globalThis.document) {
  if (!doc || doc.visibilityState !== 'hidden') return Promise.resolve();
  return new Promise((resolve) => {
    const onChange = () => {
      if (doc.visibilityState === 'hidden') return;
      doc.removeEventListener('visibilitychange', onChange);
      resolve();
    };
    doc.addEventListener('visibilitychange', onChange);
  });
}

// Runs fn(), retrying after connection failures only. Errors the server reported (a bad
// link, a private video, a timeout) are thrown at once.
export async function withNetworkRetry(fn, {
  delays = NETWORK_RETRY_DELAYS_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  waitVisible = whenVisible,
  onRetry = null,
  shouldStop = () => false,
} = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isNetworkError(err) || attempt >= delays.length || shouldStop()) throw err;
      if (onRetry) onRetry(attempt + 1, err);
      await sleep(delays[attempt]);
      await waitVisible();
      if (shouldStop()) throw err;
    }
  }
}
