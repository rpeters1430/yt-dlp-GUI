// Material 3 Expressive color mode: 'dark' (default), 'light', or 'system'.
const THEME_KEY = 'ytdlp-gui-theme';
const LEGACY_SCANLINES_KEY = 'ytdlp-gui-scanlines';

export function getTheme() {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
    return 'dark';
  } catch {
    return 'dark';
  }
}

export function resolveTheme(mode = getTheme()) {
  if (mode === 'system') {
    if (typeof window !== 'undefined' && window.matchMedia) {
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
    return 'dark';
  }
  return mode === 'light' ? 'light' : 'dark';
}

export function applyTheme(mode) {
  const resolved = resolveTheme(mode);
  document.documentElement.setAttribute('data-theme', resolved);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', resolved === 'light' ? '#f7f8fd' : '#10111a');
  }
}

export function setTheme(mode) {
  const next = mode === 'light' || mode === 'system' ? mode : 'dark';
  try {
    if (next === 'dark') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, next);
  } catch {
    // ignore storage failures (private browsing, etc.)
  }
  applyTheme(next);
}

let mediaListenerBound = false;

export function initTheme() {
  try {
    localStorage.removeItem(LEGACY_SCANLINES_KEY);
  } catch {
    // ignore
  }
  applyTheme(getTheme());

  if (!mediaListenerBound && typeof window !== 'undefined' && window.matchMedia) {
    mediaListenerBound = true;
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = () => {
      if (getTheme() === 'system') applyTheme('system');
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
  }
}
