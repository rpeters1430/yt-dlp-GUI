// Generic link grabber: fetches a web page (optionally following its rel="next" pagination,
// with cookies from a Netscape cookies.txt), collects the outbound links, embedded players and
// direct media files it contains, and hands a chosen set to a downloader — this app's own
// yt-dlp queue, JDownloader (Click'n'Load) or aria2 (JSON-RPC). It has no per-site scraping
// logic: anything a page links to is reported, grouped by host, and the user picks.
const fs = require('fs');
const path = require('path');
const { parse: parseHtml } = require('node-html-parser');
const db = require('../db');
const ytdlp = require('./ytdlp');
const solverrProxy = require('./solverrProxy');
const forumBrowser = require('./forumBrowser');
const { COOKIES_FILE, CRAWLER_COOKIES_FILE, CONFIG_DIR } = require('./ytdlpPaths');
const { solveWithFlareSolverr, fetchWithCurlCffi, testSolverConnection } = require('./stealthFetch');

const DEFAULT_MAX_PAGES = 5;
const MAX_PAGES_LIMIT = 25;
const MAX_LINKS = 2000;
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20000;
const PROXY_FETCH_TIMEOUT_MS = 120000;
const MAX_REDIRECTS = 5;
// Pause between page fetches so a multi-page crawl doesn't hammer the site.
const PAGE_DELAY_MS = 1500;
const FETCH_RETRIES = 2;
const RETRY_BASE_MS = 2000;
const MAX_RETRY_AFTER_MS = 30000;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504, 520, 521, 522, 524]);
// Enough of an error page to recognise a Cloudflare challenge.
const ERROR_BODY_BYTES = 256 * 1024;
const USER_AGENT = process.platform === 'win32'
  ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
  : 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const VIDEO_EXT = /\.(?:mp4|m4v|webm|mkv|mov|avi|wmv|flv|ts|m3u8|mpd)(?:$|[?#])/i;
const AUDIO_EXT = /\.(?:mp3|m4a|aac|flac|opus|ogg|wav)(?:$|[?#])/i;
const ARCHIVE_EXT = /\.(?:zip|rar|7z|tar|gz)(?:$|[?#])/i;
// Page furniture that's never what anyone is grabbing.
const ASSET_EXT = /\.(?:css|js|mjs|json|xml|ico|woff2?|ttf|eot|svg)(?:$|[?#])/i;

// --- cookies ---------------------------------------------------------------------------

// Netscape cookies.txt rows: domain, includeSubdomains, path, secure, expiry, name, value.
// A "#HttpOnly_" prefix marks a real HttpOnly cookie, not a comment.
function parseNetscapeCookies(text) {
  const cookies = [];
  for (let line of String(text || '').split('\n')) {
    line = line.replace(/\r$/, '');
    if (line.startsWith('#HttpOnly_')) line = line.slice('#HttpOnly_'.length);
    else if (!line.trim() || line.trim().startsWith('#')) continue;
    let parts = line.split('\t');
    if (parts.length < 7) {
      // Fallback: split on whitespace (for copy-pasted or spaces-formatted Netscape cookies)
      // The first 6 tokens are domain, includeSubdomains, path, secure, expiry, name.
      // Token 7+ is the cookie value (which may contain spaces or symbols).
      // The TRUE/FALSE columns tell it apart from a "name=value; ..." header with six or more cookies.
      const tokens = line.trim().split(/\s+/);
      const isFlag = (v) => /^(?:true|false)$/i.test(v || '');
      if (tokens.length >= 6 && isFlag(tokens[1]) && isFlag(tokens[3])) {
        parts = [...tokens.slice(0, 6), tokens.slice(6).join(' ')];
      } else {
        continue;
      }
    }
    const name = parts[5];
    if (!name) continue;
    cookies.push({
      domain: parts[0].toLowerCase(),
      path: parts[2] || '/',
      secure: String(parts[3] || '').toUpperCase() === 'TRUE',
      expiry: Number(parts[4]) || 0,
      name,
      value: parts.length > 6 ? parts.slice(6).join('\t') : '',
    });
  }
  return cookies;
}

// Unix seconds, with 0 for a session cookie. Exports also use -1 for those, and some milliseconds.
function normalizeExpiry(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e11 ? Math.floor(n / 1000) : n;
}

// Parses cookies from Netscape format, JSON array (Cookie-Editor format), or key=value headers.
function parseCookiesContent(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return [];

  // Try JSON (e.g. Cookie-Editor export)
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      // An array, a { cookies: [...] } wrapper (Playwright's storage state), or a name -> value map.
      const wrapped = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.cookies) ? parsed.cookies : null);
      const list = wrapped || Object.entries(parsed).map(([k, v]) => ({ name: k, value: String(v) }));
      const cookies = [];
      for (const item of list) {
        if (!item || !item.name) continue;
        cookies.push({
          domain: (item.domain || '').toLowerCase().replace(/^\./, ''),
          path: item.path || '/',
          secure: Boolean(item.secure),
          expiry: normalizeExpiry(item.expirationDate ?? item.expires ?? item.expiry),
          name: item.name,
          value: String(item.value ?? ''),
        });
      }
      if (cookies.length > 0) return cookies;
    } catch {
      // Fall through
    }
  }

  // Netscape cookies.txt
  const netscape = parseNetscapeCookies(trimmed);
  if (netscape.length > 0) return netscape;

  // Raw header fallback: "name=val; name2=val2"
  if (trimmed.includes('=')) {
    const cookies = [];
    for (const part of trimmed.replace(/^cookie:\s*/i, '').split(';')) {
      const p = part.trim();
      if (!p || !p.includes('=')) continue;
      const [k, ...v] = p.split('=');
      cookies.push({
        domain: '',
        path: '/',
        secure: false,
        expiry: 0,
        name: k.trim(),
        value: v.join('=').trim(),
      });
    }
    if (cookies.length > 0) return cookies;
  }

  return [];
}

// The cookies a browser would send to `url`: domain, path, secure and expiry all have to
// match, so a cookie is never leaked to a host it wasn't set for (including redirects). Everything that leaves this process for a page
// fetch — the Cookie header, the challenge solver's browser, the curl_cffi fallback — goes
// through this, so e.g. YouTube/Google login cookies from the shared cookies.txt never reach a
// forum or the solver.
function cookiesFor(cookies, url, now = Date.now()) {
  let parsed;
  try { parsed = new URL(url); } catch { return []; }
  const host = parsed.hostname.toLowerCase();
  const nowSec = Math.floor(now / 1000);
  const matched = [];
  for (const c of cookies || []) {
    const domain = (c.domain || '').replace(/^\./, '');
    if (domain && host !== domain && !host.endsWith(`.${domain}`)) continue;
    if (c.secure && parsed.protocol !== 'https:') continue;
    if (c.expiry === 1) continue;
    if (c.expiry && c.expiry < nowSec && !/^(__ddg|cf_|yMzi|xf_)/i.test(c.name)) continue;
    const cookiePath = c.path || '/';
    if (!(parsed.pathname === cookiePath || parsed.pathname.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`))) continue;
    matched.push(c);
  }
  return matched;
}

// Whether a cookie is the host's, expired or not.
function belongsTo(cookie, host) {
  const domain = (cookie.domain || '').replace(/^\./, '');
  return Boolean(domain) && (host === domain || host.endsWith(`.${domain}`));
}

function forHost(cookies, host) {
  return cookies.filter((c) => belongsTo(c, host));
}

function cookieHeaderFor(cookies, url, now = Date.now()) {
  return cookiesFor(cookies, url, now).map((c) => `${c.name}=${c.value}`).join('; ');
}

function getCrawlerCookiesStatus() {
  const candidateFiles = [
    { file: CRAWLER_COOKIES_FILE, configured: true, hasFile: true },
    { file: COOKIES_FILE, configured: false, fallbackAvailable: true },
    { file: path.resolve(path.dirname(CONFIG_DIR), 'crawler', 'cookies.txt'), configured: false, fallbackAvailable: true },
  ];
  for (const { file: filePath, configured, fallbackAvailable, hasFile } of candidateFiles) {
    if (fs.existsSync(filePath)) {
      try {
        const stat = fs.statSync(filePath);
        if (stat.size > 0) {
          const content = fs.readFileSync(filePath, 'utf8');
          const cookies = parseCookiesContent(content);
          if (cookies.length > 0) {
            const domains = [...new Set(cookies.map((c) => c.domain).filter(Boolean))];
            return {
              configured: Boolean(configured),
              fallbackAvailable: Boolean(fallbackAvailable),
              cookieCount: cookies.length,
              domains,
              hasFile: Boolean(hasFile),
            };
          }
        }
      } catch {
        // Continue checking other candidates
      }
    }
  }
  return { configured: false, cookieCount: 0, domains: [] };
}

function saveCrawlerCookies(content) {
  if (!content || typeof content !== 'string' || !content.trim()) {
    throw new Error('Cookie content is required');
  }
  const cookies = parseCookiesContent(content);
  if (cookies.length === 0) {
    throw new Error('No valid cookies found. Please paste Netscape cookies.txt or JSON cookie export.');
  }
  const dir = path.dirname(CRAWLER_COOKIES_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(CRAWLER_COOKIES_FILE, content.trim(), { mode: 0o600 });
  const domains = [...new Set(cookies.map((c) => c.domain).filter(Boolean))];
  forumBrowser.clearNeedsLogin(domains);
  return { ok: true, cookieCount: cookies.length, domains };
}

function deleteCrawlerCookies() {
  if (fs.existsSync(CRAWLER_COOKIES_FILE)) {
    fs.unlinkSync(CRAWLER_COOKIES_FILE);
  }
  return { ok: true };
}

// Cookies pasted for one crawl replace the saved ones rather than adding to them. Saved cookies
// come from the crawler's own file, else the global cookies.txt, and only when useSavedCookies.
// A cookie with no domain (pasted as a "name=val; ..." header) is scoped to the crawled site,
// so a redirect to another host can't carry it along.
//
// The forum browser's cookies for the site replace the uploaded ones unless those were uploaded
// later. They come with the User-Agent they were issued to.
function loadCookies({ cookiesText, useSavedCookies, siteHost }) {
  let userAgent = '';
  let cookies = cookiesText ? parseCookiesContent(cookiesText) : [];
  if (cookies.length === 0 && useSavedCookies) {
    const candidateFiles = [
      CRAWLER_COOKIES_FILE,
      COOKIES_FILE,
      path.resolve(path.dirname(CONFIG_DIR), 'crawler', 'cookies.txt'),
    ];
    const file = candidateFiles.find((f) => {
      try { return fs.statSync(f).size > 0; } catch { return false; }
    });
    if (file) cookies = parseCookiesContent(fs.readFileSync(file, 'utf8'));
    const saved = forumBrowser.savedFor(siteHost);
    const uploadedLater = saved && file === CRAWLER_COOKIES_FILE
      && forHost(cookies, siteHost).length > 0 && fs.statSync(file).mtimeMs > saved.savedAt;
    if (saved && !uploadedLater) {
      cookies = [...cookies.filter((c) => c.domain && !belongsTo(c, siteHost)), ...saved.cookies];
      userAgent = saved.userAgent || '';
    }
  }
  return { cookies: cookies.map((c) => (c.domain ? c : { ...c, domain: siteHost })), userAgent };
}

// --- HTML parsing ----------------------------------------------------------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#x27': "'", '#47': '/', '#x2F': '/' };
function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, name) => {
    if (ENTITIES[name] !== undefined) return ENTITIES[name];
    if (!name.startsWith('#')) return m;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    // Past the last code point fromCodePoint throws, which would end the whole crawl.
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

// Hosts that keep the decryption key or file id after the '#': without it the link is useless.
// Everywhere else a fragment is only a position on the page.
const FRAGMENT_HOST = /^(?:www\.)?(?:mega\.(?:nz|co\.nz|io)|transfer\.it|drive\.proton\.me|send\.vis\.ee|wormhole\.app)$/i;

function resolveUrl(raw, baseUrl) {
  if (!raw) return null;
  const value = decodeEntities(raw.trim());
  if (!value || /^(?:javascript|mailto|tel|data|blob):/i.test(value) || value.startsWith('#')) return null;
  try {
    const u = new URL(value, baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!FRAGMENT_HOST.test(u.hostname)) u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

// Forums and link shorteners often wrap outbound links in their own redirect page, e.g.
// /redirect?to=<url> or ?url=<base64>. Unwrap one level when a query value is itself a URL.
function unwrapRedirect(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return url; }
  for (const [, value] of parsed.searchParams) {
    if (/^https?:\/\//i.test(value)) return value;
    if (/^[A-Za-z0-9+/_-]{16,}={0,2}$/.test(value)) {
      try {
        const decoded = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
        if (/^https?:\/\/[^\s]+$/i.test(decoded)) return decoded;
      } catch { /* not base64 */ }
    }
  }
  return url;
}

const BARE_HOST_REGEX = /\b((?:(?:https?:\/\/)?(?:[a-z0-9-]+\.)?(?:pixeldrain\.com|pixeldra\.in|gofile\.io|turbo\.cr|saint2\.su|1fichier\.com|rapidgator\.net|mediafire\.com|krakenfiles\.com|workupload\.com|send\.cm|qiwi\.gg|terabox\.com|teraboxapp\.com|katfile\.com|filecrypt\.(?:cc|co)|buzzheavier\.com|fastupload\.io|catbox\.moe|quax\.is|mega\.(?:nz|co\.nz)|(?:bunkr|filester|cyberdrop)\.[a-z]{2,8}))\/[^\s"'<>()[\]{}]+)/gi;

// \b keeps words like "bypass:" and "compass =" from reading as a password label.
const PASSWORD_PATTERNS = [
  /\b(?:archive\s*)?pass(?:word)?\s*(?:is\b|:|=)\s*["']([^"'\n<]{2,60})["']/gi,
  /\bpw\s*(?:is\b|:|=)\s*["']([^"'\n<]{2,60})["']/gi,
  /\b(?:archive\s*)?pass(?:word)?\s*(?:is\b|:|=)\s*["']?([^\s"'\n<>]+)/gi,
  /\bpw\s*(?:is\b|:|=)\s*["']?([^\s"'\n<>]+)/gi,
  /\bpass\s*(?:is\b|:|=)\s*["']?([^\s"'\n<>]+)/gi,
  /contrase[ñn]a\s*(?:is\b|:|=)\s*["']?([^\s"'\n<>]+)/gi,
  /mot\s*de\s*passe\s*(?:is\b|:|=)\s*["']?([^\s"'\n<>]+)/gi,
];

const IGNORE_PASSWORDS = new Set([
  'none', 'n/a', 'no', 'required', 'protected', 'unknown', 'null', 'false', 'true',
  'password', 'pass', 'pw', 'yes', 'link', 'download', 'here', 'mega', 'pixeldrain', 'forgot',
]);

function extractPasswords(text) {
  if (!text) return [];
  const found = new Set();
  for (const pat of PASSWORD_PATTERNS) {
    for (const m of text.matchAll(pat)) {
      const clean = m[1].replace(/^[.,;:"'!?[\]()]+|[.,;:"'!?[\]()]+$/g, '');
      if (clean && clean.length >= 2 && !IGNORE_PASSWORDS.has(clean.toLowerCase()) && !clean.startsWith('http')) {
        found.add(clean);
      }
    }
  }
  return [...found];
}

// The padding is optional: posters often leave it off.
const BASE64_PATTERN = /[A-Za-z0-9+/_-]{16,}={0,2}/g;

function extractBase64Links(text) {
  if (!text) return [];
  const found = [];
  const matches = text.match(BASE64_PATTERN) || [];
  for (const candidate of matches) {
    if (candidate.length < 16) continue;
    try {
      // Node's decoder takes either alphabet, with or without padding.
      const decoded = Buffer.from(candidate, 'base64').toString('utf8');
      for (const m of decoded.matchAll(/https?:\/\/[^\s"'<>()[\]{}]+/gi)) {
        const clean = m[0].replace(/[.,;:!?]+$/, '');
        if (clean && !found.includes(clean)) {
          found.push(clean);
        }
      }
      for (const m of decoded.matchAll(BARE_HOST_REGEX)) {
        let clean = m[1].replace(/[.,;:!?]+$/, '');
        if (!/^https?:\/\//i.test(clean)) clean = `https://${clean}`;
        if (clean && !found.includes(clean)) {
          found.push(clean);
        }
      }
    } catch {
      // ignore invalid base64
    }
  }
  return found;
}

// Automated mirror re-upload accounts whose posts only repeat links from earlier posts.
const BOT_AUTHORS = new Set(['sussybot']);
// XenForo's post container. Pages without one are read whole, minus PAGE_CHROME.
const POST_SELECTOR = 'article.message--post';
// XenForo 1 wraps the post itself in <blockquote class="messageText">, so that one isn't a quote.
const QUOTE_SELECTOR = '.bbCodeBlock--quote, blockquote:not(.messageText)';
// Site furniture and signatures: their links (ads, socials, "similar threads") are never the
// content being grabbed.
const PAGE_CHROME = 'header, nav, footer, aside, .message-signature, .p-breadcrumbs, .block--similarContents';

// Quotes go so a reply quoting the OP doesn't re-list its links; nested quotes go with them.
function removeQuotesAndBots(root, { skipQuotes, skipBots }) {
  if (skipQuotes) {
    for (const el of root.querySelectorAll(QUOTE_SELECTOR)) el.remove();
  }
  if (skipBots) {
    for (const el of root.querySelectorAll('article[data-author]')) {
      if (BOT_AUTHORS.has(String(el.getAttribute('data-author')).trim().toLowerCase())) {
        el.remove();
      }
    }
  }
}

function stripQuotesAndBots(html, { skipQuotes = true, skipBots = true } = {}) {
  const root = parseHtml(html);
  removeQuotesAndBots(root, { skipQuotes, skipBots });
  return root.toString();
}

// XenForo marks a post as data-content="post-123" (id="js-post-123" on older themes).
function postInfo(postEl) {
  const raw = postEl.getAttribute('data-content') || postEl.getAttribute('id') || '';
  const id = (raw.match(/post-(\d+)/) || [])[1] || '';
  return { postId: id, author: String(postEl.getAttribute('data-author') || '').trim() };
}

function cleanThreadTitle(title) {
  if (!title) return '';
  let clean = title.replace(/\s*\|\s*SimpCity.*$/i, '');
  clean = clean.replace(/\s+/g, ' ').trim();
  clean = clean.replace(/[\\/*?:"<>|]/g, '');
  return clean;
}

function parseThreadUrl(rawUrl) {
  const url = (rawUrl || '').split('?')[0].split('#')[0].replace(/\/+$/, '');
  // The forum may live under a path (/community/threads/...). Permalinks count as the thread.
  const match = url.match(/^(https?:\/\/[^/]+(?:\/[^/]+)*?\/threads\/[^/]+)(?:\/page-(\d+)|\/post-\d+|\/latest|\/unread)?$/i);
  if (match) {
    const base = match[1].replace(/\/+$/, '') + '/';
    const page = match[2] ? parseInt(match[2], 10) : 1;
    return { isThread: true, baseUrl: base, page };
  }
  return { isThread: false, baseUrl: (rawUrl || '').replace(/\/+$/, '') + '/', page: 1 };
}

function getThreadPageUrl(baseUrl, pageNum) {
  const base = baseUrl.replace(/\/+$/, '') + '/';
  if (pageNum <= 1) return base;
  return `${base}page-${pageNum}`;
}

// Only /page-N links under `baseUrl` count, so a post linking another thread's page 400
// doesn't inflate this thread's page count.
function detectMaxPage(html, currentPage = 1, baseUrl = '') {
  const pages = [currentPage];
  for (const m of html.matchAll(/class="[^"]*(?:pageNav-page|pageNav-main)[^"]*"[^>]*>(\d+)</gi)) {
    const n = parseInt(m[1], 10);
    if (!isNaN(n) && n > 0 && n < 100000) pages.push(n);
  }
  let threadPath = '';
  try {
    threadPath = new URL(baseUrl).pathname.replace(/\/+$/, '');
  } catch {
    // No base URL: the pageNav markup above is all there is to go on
  }
  // The page navigation itself counts whatever the thread's current slug is (renamed threads).
  const root = parseHtml(html);
  for (const el of root.querySelectorAll('.pageNav-page, .pageNav-page a')) {
    const n = Number(el.text.trim());
    if (Number.isInteger(n) && n > 0 && n < 100000) pages.push(n);
  }
  for (const el of root.querySelectorAll('.pageNavSimple-el--current')) {
    const n = Number((el.text.match(/(\d+)\s*$/) || [])[1]);
    if (Number.isInteger(n) && n > 0 && n < 100000) pages.push(n);
  }
  if (!threadPath) return Math.max(...pages);
  const escaped = threadPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const m of html.matchAll(new RegExp(`${escaped}/page-(\\d+)["'/?#]`, 'gi'))) {
    const n = parseInt(m[1], 10);
    if (!isNaN(n) && n > 0 && n < 100000) pages.push(n);
  }
  return Math.max(...pages);
}

const SHORTENED_URL_TEXT = /^\s*(?:https?:\/\/|www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/?\S*(?:\.\.\.|…)/i;

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

function pageTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1].replace(/\s+/g, ' ').trim()).slice(0, 300) : '';
}

// rel="next" on a <link> or <a> is how most forums, blogs and galleries mark the next page.
function findNextPage(html, baseUrl) {
  const tags = html.match(/<(?:link|a)\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const rel = (attr(tag, 'rel') || '').toLowerCase().split(/\s+/);
    if (rel.includes('next')) {
      const next = resolveUrl(attr(tag, 'href'), baseUrl);
      if (next) return next;
    }
  }
  return null;
}

// Returns [{ url, source, postId, author, passwords }] where source is 'embed'
// (iframe/video/audio/source/embed or a data-* media attribute), 'link' (an <a href>),
// 'text' (a bare URL in the text) or 'base64' (a decoded URL). On a forum page each link
// carries the post it came from and the passwords given in that post; elsewhere postId and
// author are ''. All passwords found are also attached as `links.passwords = [...]`.
function extractLinks(html, baseUrl, options = {}) {
  const { skipQuotes = true, skipBots = true, decodeBase64 = true } = options;
  const root = parseHtml(html);
  for (const el of root.querySelectorAll('script, style, noscript, template')) el.remove();
  removeQuotesAndBots(root, { skipQuotes, skipBots });
  for (const el of root.querySelectorAll(PAGE_CHROME)) el.remove();

  const pageHost = hostOf(baseUrl);
  // Only the site's own links can be redirect wrappers; an outbound link's query string
  // (e.g. ?ref=https://...) is left alone.
  const unwrapOwn = (url) => (hostOf(url) === pageHost ? unwrapRedirect(url) : url);
  const posts = root.querySelectorAll(POST_SELECTOR);
  const blocks = posts.length ? posts : [root];
  const found = [];
  const allPasswords = new Set();

  for (const block of blocks) {
    const info = posts.length ? postInfo(block) : { postId: '', author: '' };
    // A long URL used as link text is shown shortened ("https://host/d/abc..."). The href has
    // the real one; read as text it would come out as a second, broken link.
    const textBlock = parseHtml(block.toString());
    for (const el of textBlock.querySelectorAll('a[href]')) {
      if (SHORTENED_URL_TEXT.test(el.text)) el.remove();
    }
    // <wbr> and zero-width spaces only mark where a long word may wrap.
    const markup = (textBlock.innerHTML || '').replace(/<wbr[^>]*>|\u200b|\u2060|\ufeff|&#x200b;|&#x2060;|&#xfeff;/gi, '');
    // Tags become spaces so "Password: abc<br>Mirror" doesn't read as one word.
    const text = decodeEntities(markup.replace(/<[^>]+>/g, ' '));
    const passwords = extractPasswords(text);
    for (const pw of passwords) allPasswords.add(pw);
    const seen = new Set();
    const add = (url, source) => {
      if (!url || seen.has(url)) return;
      seen.add(url);
      found.push({ url, source, ...info, passwords });
    };

    for (const el of block.querySelectorAll('iframe, video, audio, source, embed')) {
      for (const name of ['src', 'data-src', 'data-url', 'data-video']) add(resolveUrl(el.getAttribute(name), baseUrl), 'embed');
    }
    // Lazy-loaded players and XenForo media wrappers keep their URL in a data attribute.
    for (const el of block.querySelectorAll('[data-url], [data-src], [data-href], [data-video]')) {
      for (const name of ['data-url', 'data-src', 'data-href', 'data-video']) {
        const url = resolveUrl(el.getAttribute(name), baseUrl);
        if (url) add(unwrapOwn(url), 'embed');
      }
    }
    for (const el of block.querySelectorAll('a[href]')) {
      const url = resolveUrl(el.getAttribute('href'), baseUrl);
      if (url) add(unwrapOwn(url), 'link');
    }

    for (const m of text.matchAll(/https?:\/\/[^\s"'<>()[\]{}]+/gi)) {
      add(resolveUrl(m[0].replace(/[.,;:!?]+$/, ''), baseUrl), 'text');
    }
    // Known hoster URLs written without a scheme (gofile.io/d/..., pixeldrain.com/u/...).
    for (const m of text.matchAll(BARE_HOST_REGEX)) {
      const raw = m[1].replace(/[.,;:!?]+$/, '');
      add(resolveUrl(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`, baseUrl), 'text');
    }
    if (decodeBase64) {
      for (const b64Url of extractBase64Links(text)) {
        const url = resolveUrl(b64Url, baseUrl);
        if (url) add(unwrapOwn(url), 'base64');
      }
    }
  }

  found.passwords = [...allPasswords];
  return found;
}

function classify(url, source) {
  if (VIDEO_EXT.test(url)) return 'video';
  if (AUDIO_EXT.test(url)) return 'audio';
  if (ARCHIVE_EXT.test(url)) return 'archive';
  if (source === 'embed') return 'embed';
  return 'link';
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

// File hosts: what a forum thread's links are usually for, as opposed to socials, shops and
// the like. Drives the "File hosts only" filter and thread watches' default filter.
const KNOWN_HOSTERS = [
  'mega.nz', 'mega.co.nz', 'pixeldrain.com', 'gofile.io', 'saint2.su', '1fichier.com', 'rapidgator.net',
  'mediafire.com', 'drive.google.com', 'dropbox.com', 'krakenfiles.com', 'workupload.com', 'send.cm', 'qiwi.gg',
  'terabox.com', 'teraboxapp.com', 'katfile.com', 'coomer.su', 'coomer.party', 'kemono.su', 'kemono.party',
  'filedm.com', 'streamtape.com', 'doodstream.com', 'vidoza.net', 'turbo.cr', 'filecrypt.cc', 'filecrypt.co',
  'buzzheavier.com', 'fastupload.io', 'catbox.moe', 'quax.is', 'pixeldra.in', 'mega.io', 'transfer.it', 'saint2.cr',
  'coomer.st', 'kemono.cr', 'cyberfile.me', 'ranoz.gg', 'files.fm', 'wetransfer.com', 'we.tl',
];
// Hosts that rotate through TLDs (bunkr.si, bunkr.fi, bunkr.black, ...): one file, many URLs.
const MIRROR_FAMILY = /^(?:[a-z0-9-]+\.)*(bunkrr?|cyberdrop|filester)\.[a-z]{2,8}$/;

function isKnownHoster(host) {
  return MIRROR_FAMILY.test(host) || KNOWN_HOSTERS.some((h) => host === h || host.endsWith(`.${h}`));
}

// One key per file, for de-duplication and history: the scheme, www., a trailing slash,
// tracking parameters and a mirror family's current TLD don't make it a different file.
function canonicalUrl(url) {
  let u;
  try { u = new URL(url); } catch { return String(url); }
  let host = u.hostname.toLowerCase().replace(/^www\./, '');
  const family = host.match(MIRROR_FAMILY);
  if (family) host = family[1] === 'bunkrr' ? 'bunkr' : family[1];
  if (host === 'pixeldra.in') host = 'pixeldrain.com';
  const fragment = FRAGMENT_HOST.test(u.hostname) ? u.hash : '';
  for (const key of [...u.searchParams.keys()]) {
    if (/^(?:utm_.*|fbclid|gclid)$/i.test(key)) u.searchParams.delete(key);
  }
  const query = u.searchParams.toString();
  const pathname = u.pathname.replace(/\/+$/, '') || '/';
  return `${host}${u.port ? `:${u.port}` : ''}${pathname}${query ? `?${query}` : ''}${fragment}`;
}

const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac']);
const SITE_ALIASES = { bunkrr: 'bunkr', teraboxapp: 'terabox', pixeldra: 'pixeldrain' };

function siteName(host) {
  const labels = String(host || '').toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (labels.length < 2 || /^\d+$/.test(labels.at(-1))) return labels.join('.');
  let i = labels.length - 2;
  if (labels.length >= 3 && labels.at(-1).length === 2 && SECOND_LEVEL.has(labels[i])) i -= 1;
  return SITE_ALIASES[labels[i]] || labels[i];
}

// Drops the page's own navigation: links back to the crawled site are only kept when they're
// embeds or point straight at a media/archive file (e.g. an attachment the site hosts itself).
function shouldKeep(url, source, siteHost) {
  if (ASSET_EXT.test(url)) return false;
  const kind = classify(url, source);
  if (hostOf(url) === siteHost && kind === 'link') return false;
  return true;
}

// --- fetching --------------------------------------------------------------------------

// Rejects with the signal's reason as soon as it aborts, so a cancelled crawl doesn't sit out
// its politeness delay.
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readCapped(res, maxBytes) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`Page is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// A Cloudflare interstitial ("Just a moment...") rather than the forum's own error page.
function isCloudflareChallenge(res, body) {
  if (res.headers.get('cf-mitigated') === 'challenge') return true;
  if (!/cloudflare/i.test(res.headers.get('server') || '')) return false;
  return /<title>\s*Just a moment|challenge-platform|cf-chl-|cf_chl_/i.test(body);
}

// DDoS-Guard's own check page, as opposed to a site behind it answering 403 itself.
function isDdosGuardChallenge(res, body) {
  if (!/ddos-guard/i.test(res.headers.get('server') || '')) return false;
  return /<title>\s*DDoS-Guard|check\.ddos-guard|ddos-guard\.net\/(?:js|static)/i.test(body);
}

// Some challenge pages are served with status 200, and a solver or curl_cffi answer has no headers
// to go by, so the HTML alone has to tell.
const { CHALLENGE_HTML } = forumBrowser;

// Thrown when a site's bot check stands in the way. Thread watches wait before asking it again.
class ChallengeError extends Error {
  constructor(message, host) {
    super(message);
    this.challengeHost = host;
  }
}

// XenForo's login cookie is <prefix>_user, next to <prefix>_csrf or <prefix>_session. The prefix
// is "xf" unless the forum chose its own. Returns the cookie's name, or ''.
function loginCookieName(names) {
  const all = new Set(names);
  return names.find((n) => {
    if (n === 'xf_user') return true;
    if (!n.endsWith('_user')) return false;
    const prefix = n.slice(0, -'_user'.length);
    return all.has(`${prefix}_csrf`) || all.has(`${prefix}_session`);
  }) || '';
}

class LoginRequiredError extends Error {}

// XenForo says on <html> which page it rendered, so a login form isn't read as an empty thread.
function isLoginPage(html) {
  return /<html\b[^>]*\bdata-template=["']login["']/i.test(html);
}

function isGuestPage(html) {
  return /<html\b[^>]*\bdata-logged-in=["']false["']/i.test(html);
}

function assertNotLoginPage(url, html) {
  if (!isLoginPage(html)) return;
  throw new LoginRequiredError(`${new URL(url).host} asked for a login. Log in under Forum logins, or export fresh cookies from your browser under Crawler cookies.`);
}

// Set when login cookies were sent but the forum still treated the crawler as a guest, who often
// sees a thread with its links hidden.
function guestWarning(url, html, cookies) {
  if (!isGuestPage(html)) return '';
  const login = loginCookieName(forHost(cookies, new URL(url).hostname).map((c) => c.name));
  if (!login) return '';
  return `${new URL(url).host} didn't accept the saved login (${login}), so links may be hidden. Log in under Forum logins, or export fresh cookies.`;
}

// Cookies a site sets during a crawl (DDoS-Guard's __ddg*, a refreshed XenForo session) are
// kept for the rest of that crawl, as a browser would. They're never written to the saved file.
function rememberSetCookies(cookies, res, url) {
  let headers = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  if (!headers.length && res.headers.get('set-cookie')) {
    headers = [res.headers.get('set-cookie')];
  }
  if (!headers.length) return;
  const host = new URL(url).hostname.toLowerCase();
  const nowSec = Math.floor(Date.now() / 1000);
  for (const header of headers) {
    const [pair, ...attrs] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const cookie = { domain: host, path: '/', secure: false, expiry: 0, name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim() };
    let foreign = false;
    let maxAge = null;
    for (const attr of attrs) {
      const [rawKey, ...rest] = attr.split('=');
      const key = rawKey.trim().toLowerCase();
      const val = rest.join('=').trim();
      if (key === 'domain' && val) {
        const d = val.replace(/^\./, '').toLowerCase();
        // A host may set cookies for itself or a parent domain, never for another site.
        if (d.includes('.') && (host === d || host.endsWith(`.${d}`))) cookie.domain = d;
        else foreign = true;
      } else if (key === 'path' && val.startsWith('/')) {
        cookie.path = val;
      } else if (key === 'secure') {
        cookie.secure = true;
      } else if (key === 'max-age' && Number.isFinite(Number(val))) {
        maxAge = Number(val);
      } else if (key === 'expires') {
        const t = Date.parse(val);
        if (!Number.isNaN(t)) cookie.expiry = Math.max(1, Math.floor(t / 1000));
      }
    }
    if (foreign) continue;
    // Max-Age wins over Expires; zero or less deletes the cookie (an expiry in the past does too).
    if (maxAge !== null) cookie.expiry = maxAge > 0 ? nowSec + maxAge : 1;
    const i = cookies.findIndex((c) => c.name === cookie.name && (c.domain || '').replace(/^\./, '') === cookie.domain && (c.path || '/') === cookie.path);
    if (i >= 0) cookies[i] = cookie;
    else cookies.push(cookie);
  }
}

function rememberSolverCookies(cookies, newCookies, targetUrl = '') {
  if (!Array.isArray(newCookies)) return;
  let targetHost = '';
  try { targetHost = new URL(targetUrl).hostname.toLowerCase(); } catch (_) {}
  for (const nc of newCookies) {
    if (!nc || !nc.name) continue;
    const domain = (nc.domain || targetHost || '').replace(/^\./, '').toLowerCase();
    if (targetHost && domain && targetHost !== domain && !targetHost.endsWith(`.${domain}`)) continue;
    const expiryVal = nc.expiry ?? nc.expires ?? nc.expirationDate ?? 0;
    const cookie = {
      name: nc.name,
      value: String(nc.value ?? ''),
      domain,
      path: nc.path || '/',
      secure: Boolean(nc.secure),
      expiry: typeof expiryVal === 'number' ? expiryVal : 0,
    };
    const i = cookies.findIndex((c) => c.name === cookie.name && (!cookie.domain || (c.domain || '').replace(/^\./, '') === cookie.domain));
    if (i >= 0) cookies[i] = cookie;
    else cookies.push(cookie);
  }
}

// What a 403 most likely means, from the cookies that went with the request.
function forbiddenMessage(url, cookieHeader) {
  const host = new URL(url).host;
  const names = cookieHeader ? cookieHeader.split('; ').map((p) => p.split('=')[0]) : [];
  if (!names.length) {
    return `HTTP 403 from ${host}: no cookies for ${host} were sent, so it treated the crawler as a guest. `
      + `Save cookies exported from ${host} while logged in under Crawler cookies, and keep "Use saved cookies" ticked `
      + '(cookies exported from an old domain of the site don\'t count).';
  }
  const xenforo = names.some((n) => n.startsWith('xf_'));
  const login = loginCookieName(names);
  return `HTTP 403 from ${host} with ${names.length} cookie${names.length === 1 ? '' : 's'} sent (${names.slice(0, 8).join(', ')}${names.length > 8 ? ', ...' : ''}). `
    + (xenforo && !login
      ? 'There is no xf_user among them, the cookie that keeps you logged in: sign in with "Stay logged in" ticked, then export again.'
      : 'They have probably expired or been signed out: sign in again in your browser and export fresh ones.');
}

// Retry-After is seconds or an HTTP date; anything else falls back to backoff.
function retryAfterMs(res) {
  const value = res.headers.get('retry-after');
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

// Rate limits, server errors and network failures are retried with backoff. A Cloudflare or
// DDoS-Guard 403/503 isn't: it's a challenge, and asking again only gets the same challenge.
async function requestWithRetry(url, init, { fetchImpl, retryBaseMs, signal, timeoutMs = FETCH_TIMEOUT_MS }) {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= FETCH_RETRIES;
    const timeout = AbortSignal.timeout(timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      if (last) throw new Error(`Could not fetch ${url}: ${err.message}`, { cause: err });
      await delay(retryBaseMs * 2 ** attempt, signal);
      continue;
    }
    const serverHeader = res.headers.get('server') || '';
    const challenge = (/cloudflare|ddos-guard/i.test(serverHeader)) && (res.status === 403 || res.status === 503);
    if (last || challenge || !RETRY_STATUSES.has(res.status)) return res;
    const wait = retryAfterMs(res) ?? retryBaseMs * 2 ** attempt;
    await res.body?.cancel();
    await delay(Math.min(wait, MAX_RETRY_AFTER_MS), signal);
  }
}

// Loads a page in the forum browser, which runs only for this: the site's saved cookies were
// refused or missing. Its new cookies replace the crawl's. Resolves to { page }, or { failure }.
async function renewInBrowser(url, { cookies, browser, signal }) {
  if (!browser) return {};
  const host = new URL(url).hostname;
  const normHost = hostOf(url);
  if (!browser.loads && !browser.canRenew(normHost)) {
    return forumBrowser.needsLogin.has(normHost) ? { failure: 'waiting for you to log in' } : {};
  }
  const had = forHost(cookies, host);
  let page;
  try {
    page = await browser.load(url, {
      loginExpected: Boolean(loginCookieName(had.map((c) => c.name))),
      seedCookies: cookiesFor(had, url),
    });
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    console.warn(`[linkgrabber] forum browser: ${err.message}`);
    return { failure: err.message };
  }
  const kept = cookies.filter((c) => !belongsTo(c, host) && !belongsTo(c, normHost));
  cookies.splice(0, cookies.length, ...kept, ...page.cookies);
  return { page: { url: page.url, html: page.html, userAgent: page.userAgent, warning: guestWarning(page.url, page.html, cookies) } };
}

// Follows redirects by hand so every hop passes the SSRF guard and gets only its own cookies.
async function fetchPage(url, {
  cookies, fetchImpl = solverrProxy.proxiedFetch, assertUrl = ytdlp.assertPublicUrlResolved, userAgent, retryBaseMs = RETRY_BASE_MS, signal, solverUrl, referer,
  directImpl, browser = null, route = {},
}) {
  const proxied = fetchImpl === solverrProxy.proxiedFetch && solverrProxy.isActive();
  // Bot-check cookies belong to the connection that earned them, so saved ones are tried without
  // the proxy first. `route` is shared by a crawl's pages: a direct route that failed stays off.
  const direct = directImpl || (proxied ? fetch : null);
  let browserTried = false;
  let browserFailure = '';
  // Through the Solverr proxy a request can include a whole challenge solve; giving up early
  // would only retry it and start another.
  const timeoutMs = proxied ? PROXY_FETCH_TIMEOUT_MS : FETCH_TIMEOUT_MS;
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertUrl(current);
    const headers = {
      'User-Agent': userAgent || USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': referer ? 'same-origin' : 'none',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
    };
    if (referer) headers.Referer = referer;
    const cookieHeader = cookieHeaderFor(cookies, current);
    if (cookieHeader) headers.Cookie = cookieHeader;
    // It had to be started a second time: this site refuses copied cookies altogether.
    if (browser?.loads > 1 && !browserTried) {
      browserTried = true;
      const renewed = await renewInBrowser(current, { cookies, browser, signal });
      if (renewed.page) return renewed.page;
      browserFailure = renewed.failure || '';
    }
    const useDirect = Boolean(direct && cookieHeader && !route.directFailed);
    let res;
    try {
      res = await requestWithRetry(current, { headers, redirect: 'manual' }, useDirect
        ? { fetchImpl: direct, retryBaseMs, signal, timeoutMs: FETCH_TIMEOUT_MS }
        : { fetchImpl, retryBaseMs, signal, timeoutMs });
    } catch (err) {
      if (signal?.aborted || !useDirect) throw err;
      console.warn(`[linkgrabber] direct request failed, using the proxy: ${err.message}`);
      route.directFailed = true;
      hop--;
      continue;
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      const location = res.headers.get('location');
      await res.body?.cancel();
      const next = new URL(location, current);
      next.hash = '';
      rememberSetCookies(cookies, res, current);
      current = next.toString();
      continue;
    }
    let html = null;
    if (res.ok) {
      const type = res.headers.get('content-type') || '';
      if (type && !/html|xml|text\/plain/i.test(type)) {
        await res.body?.cancel();
        throw new Error(`Not a web page (${type.split(';')[0]})`);
      }
      html = await readCapped(res, MAX_PAGE_BYTES);
    }
    if (html === null || CHALLENGE_HTML.test(html)) {
      // The cookies this answer sets are left alone: a challenge sets new, unverified ones that
      // would replace the saved ones before the fallbacks below could use them.
      const body = html ?? await readCapped(res, ERROR_BODY_BYTES).catch(() => '');
      const ddgChallenge = isDdosGuardChallenge(res, body) || (html !== null && /<title>\s*DDoS-Guard/i.test(html));
      const cfChallenge = !ddgChallenge && (html !== null || isCloudflareChallenge(res, body));

      let solverFailure = null;
      // Attempt challenge solving via Solverr or stealth curl_cffi fallback
      if (cfChallenge || ddgChallenge || res.status === 403 || res.status === 503) {
        if (!browserTried) {
          browserTried = true;
          const renewed = await renewInBrowser(current, { cookies, browser, signal });
          if (renewed.page) return renewed.page;
          browserFailure = renewed.failure || '';
        }
        if (solverUrl && !useDirect) {
          try {
            const solved = await solveWithFlareSolverr(solverUrl, current, cookiesFor(cookies, current), { signal });
            if (CHALLENGE_HTML.test(solved.html)) throw new Error('it returned the challenge page, not the site');
            if (solved.html) {
              let solvedUrl = current;
              try {
                const parsed = new URL(solved.url || current);
                if (parsed.protocol === 'http:' || parsed.protocol === 'https:') solvedUrl = parsed.toString();
              } catch (_) {}
              rememberSolverCookies(cookies, solved.cookies, solvedUrl);
              assertNotLoginPage(solvedUrl, solved.html);
              return { url: solvedUrl, html: solved.html, userAgent: solved.userAgent, warning: guestWarning(solvedUrl, solved.html, cookies) };
            }
          } catch (solverErr) {
            if (signal?.aborted) throw signal.reason;
            if (solverErr instanceof LoginRequiredError) throw solverErr;
            solverFailure = solverErr.message;
            console.warn(`[linkgrabber] solver at ${solverUrl} failed: ${solverErr.message}`);
          }
        }
        try {
          const stealth = await fetchWithCurlCffi(current, { headers, cookies: cookiesFor(cookies, current), signal, proxy: useDirect ? null : solverrProxy.curlProxyOptions() });
          if (stealth && stealth.status >= 200 && stealth.status < 300 && stealth.html && !CHALLENGE_HTML.test(stealth.html)) {
            // curl_cffi reports no domain: scoped to this host so a redirect can't carry them off.
            rememberSolverCookies(cookies, (stealth.cookies || []).map((c) => ({ ...c, domain: c.domain || new URL(current).hostname })));
            assertNotLoginPage(current, stealth.html);
            return { url: current, html: stealth.html, warning: guestWarning(current, stealth.html, cookies) };
          }
        } catch (curlErr) {
          if (signal?.aborted) throw signal.reason;
          if (curlErr instanceof LoginRequiredError) throw curlErr;
          // curl_cffi isn't available or failed: the error below says what to do instead.
        }
        if (useDirect) {
          route.directFailed = true;
          hop--;
          continue;
        }
      }

      if (cfChallenge) {
        throw new ChallengeError(
          `Cloudflare challenge on ${new URL(current).host}. `
          + (browserFailure ? `Forum browser: ${browserFailure}. Log in under Forum logins. ` : '')
          + (solverFailure ? `Challenge solver failed: ${solverFailure}. ` : '')
          + 'Export fresh cookies (including cf_clearance) from your browser, '
          + 'and set the crawler User-Agent to that browser\'s exact User-Agent: Cloudflare only honours cf_clearance from the browser it was issued to.'
          + (solverUrl ? '' : ' Or configure a Challenge Solver (FlareSolverr/Solverr) URL in Settings.'),
          new URL(current).host,
        );
      }
      if (ddgChallenge) {
        throw new ChallengeError(
          `DDoS-Guard check on ${new URL(current).host}. `
          + (browserFailure ? `Forum browser: ${browserFailure}. Log in under Forum logins. ` : '')
          + (solverFailure ? `Challenge solver failed: ${solverFailure}. ` : '')
          + 'Export fresh cookies (including the __ddg ones) from your browser, '
          + 'and set the crawler User-Agent to that browser\'s exact User-Agent.'
          + (solverUrl ? '' : ' Or configure a Challenge Solver (FlareSolverr/Solverr) URL in Settings.'),
          new URL(current).host,
        );
      }
      if (res.status === 403) throw new Error(forbiddenMessage(current, cookieHeader));
      throw new Error(`HTTP ${res.status} fetching ${current}`);
    }
    const loginGone = isLoginPage(html)
      || (isGuestPage(html) && loginCookieName(forHost(cookies, new URL(current).hostname).map((c) => c.name)));
    if (loginGone) {
      if (!browserTried) {
        const renewed = await renewInBrowser(current, { cookies, browser, signal });
        if (renewed.page) return renewed.page;
        browserFailure = renewed.failure || '';
      }
      if (browserFailure) {
        throw new LoginRequiredError(`${new URL(current).host} wants you to log in again (${browserFailure}). Log in under Forum logins, or export fresh cookies.`);
      }
    }
    rememberSetCookies(cookies, res, current);
    assertNotLoginPage(current, html);
    return { url: current, html, warning: guestWarning(current, html, cookies) };
  }
  throw new Error('Too many redirects');
}

const CANCELLED = 'Cancelled';

// Crawls `url` and following pages based on mode ('follow' | 'all' | 'last' | 'range' | 'single').
// Returns { pages, links, passwords, newCount, historyCount, maxPage, threadTitle, truncated, error,
// cancelled, hasMorePages }. `onPage` hears about each page as it's read; aborting `signal` stops
// the crawl and keeps what it found so far (error 'Cancelled'), unless it was still on the first page.
async function crawl(options) {
  // Pasted cookies are for one crawl and a guest crawl wants none: neither starts the browser.
  const wanted = options.useSavedCookies && !options.cookiesText && !options.fetchImpl;
  const browser = options.browser || (wanted
    ? forumBrowser.createLease({ assertUrl: options.assertUrl || ytdlp.assertPublicUrlResolved, signal: options.signal })
    : null);
  try {
    return await crawlPages({ ...options, browser });
  } finally {
    await browser?.close();
  }
}

async function crawlPages({
  url,
  mode = 'follow',
  maxPages = DEFAULT_MAX_PAGES,
  startPage,
  endPage,
  lastN,
  sincePage = 0,
  skipQuotes = true,
  skipBots = true,
  decodeBase64 = true,
  ignoreHistory = false,
  cookiesText = '',
  useSavedCookies = false,
  fetchImpl,
  assertUrl,
  delayMs = PAGE_DELAY_MS,
  userAgent = '',
  retryBaseMs,
  signal,
  onPage = () => {},
  solverUrl = '',
  directImpl,
  browser = null,
}) {
  const startUrl = resolveUrl(ytdlp.normalizeUrl(url), undefined);
  if (!startUrl) throw new Error('A valid http(s) URL is required');
  const limit = Math.min(Math.max(parseInt(maxPages, 10) || DEFAULT_MAX_PAGES, 1), MAX_PAGES_LIMIT);
  const { cookies, userAgent: browserUserAgent } = loadCookies({ cookiesText, useSavedCookies, siteHost: new URL(startUrl).hostname });
  let savedSolverUrl = '';
  let savedUserAgent = '';
  try {
    savedSolverUrl = db.prepare('SELECT value FROM settings WHERE key = ?').get('linkgrabber_solver_url')?.value || '';
    savedUserAgent = db.prepare('SELECT value FROM settings WHERE key = ?').get('linkgrabber_user_agent')?.value || '';
  } catch {
    // Non-fatal if DB not ready
  }
  const activeSolverUrl = (typeof solverUrl === 'string' && solverUrl.trim())
    ? solverUrl.trim()
    : (savedSolverUrl || process.env.SOLVERR_URL || process.env.SOLVER_URL || process.env.FLARESOLVERR_URL || '');
  const activeUserAgent = (typeof userAgent === 'string' && userAgent.trim())
    ? userAgent.trim()
    : (savedUserAgent || USER_AGENT);
  const fetchOpts = {
    cookies, fetchImpl, assertUrl, userAgent: browserUserAgent || activeUserAgent, retryBaseMs, signal, solverUrl: activeSolverUrl, directImpl, browser: useSavedCookies && !cookiesText ? browser : null, route: {},
  };

  const pages = [];
  // Keyed by canonicalUrl, so a file linked through two mirror domains is listed once.
  const byKey = new Map();
  const visited = new Set();
  const allPasswords = new Set();
  const pagePasswords = {};
  let truncated = false;
  let error = null;
  let pagesPlanned = 1;
  let challengeHost = null;
  const failed = (err) => {
    challengeHost = err.challengeHost || null;
    return signal?.aborted ? CANCELLED : err.message;
  };

  // 1. Fetch initial page
  const firstPage = await fetchPage(startUrl, fetchOpts);
  if (firstPage.userAgent) fetchOpts.userAgent = firstPage.userAgent;
  visited.add(firstPage.url);
  visited.add(startUrl);
  // Where the redirects ended is what counts: a forum that changed domain, a renamed thread, or
  // a permalink that lands on a page of it.
  const siteHost = hostOf(firstPage.url);
  const landed = parseThreadUrl(firstPage.url);
  const threadInfo = landed.isThread ? landed : parseThreadUrl(startUrl);
  let warning = firstPage.warning || '';

  const firstTitle = pageTitle(firstPage.html);
  const detectedMaxPage = detectMaxPage(firstPage.html, threadInfo.page, threadInfo.isThread ? threadInfo.baseUrl : '');

  function addPage(page, pageNumber) {
    if (page.userAgent) fetchOpts.userAgent = page.userAgent;
    if (page.warning) warning = page.warning;
    pages.push({ url: page.url, title: pageTitle(page.html), page: pageNumber });
    const extracted = extractLinks(page.html, page.url, { skipQuotes, skipBots, decodeBase64 });
    for (const pw of (extracted.passwords || [])) {
      allPasswords.add(pw);
      pagePasswords[pageNumber] = [...new Set([...(pagePasswords[pageNumber] || []), pw])];
    }

    for (const { url: link, source, postId, author, passwords } of extracted) {
      if (!shouldKeep(link, source, siteHost)) continue;
      const key = canonicalUrl(link);
      const existing = byKey.get(key);
      if (existing) {
        existing.count++;
        if (source === 'embed' && existing.source !== 'embed') {
          existing.source = 'embed';
          existing.kind = classify(existing.url, 'embed');
        }
        continue;
      }
      if (byKey.size >= MAX_LINKS) { truncated = true; continue; }
      const host = hostOf(link);
      // The first post a link appears in is where it was shared; later ones are reposts.
      byKey.set(key, {
        url: link, host, hoster: isKnownHoster(host), kind: classify(link, source), source, page: pageNumber, count: 1, postId, author, passwords,
      });
    }
    onPage({ page: pageNumber, pagesDone: pages.length, pagesPlanned, links: byKey.size, title: cleanThreadTitle(firstTitle) });
  }

  // 2. Fetch remaining pages based on mode
  const threadMode = threadInfo.isThread && ['all', 'last', 'range'].includes(mode);
  let hasMorePages;
  // The last page before the first one that was asked for but not read (0 when none was).
  let readThrough = 0;
  if (threadMode) {
    // Every page the mode asks for, before the per-crawl cap; whatever isn't crawled from it
    // (cap, link limit or a failed page) is what hasMorePages reports.
    const requested = [];
    if (mode === 'all') {
      for (let p = 1; p <= detectedMaxPage; p++) requested.push(p);
    } else if (mode === 'last') {
      const n = Math.min(Math.max(parseInt(lastN, 10) || 3, 1), MAX_PAGES_LIMIT);
      const minFromLast = Math.max(1, detectedMaxPage - n + 1);
      const parsedSince = parseInt(sincePage, 10) || 0;
      const minFromSince = parsedSince > 0 ? Math.max(1, parsedSince - n + 1) : minFromLast;
      const start = Math.min(minFromLast, minFromSince);
      for (let p = start; p <= detectedMaxPage; p++) requested.push(p);
    } else {
      const s = Math.max(1, parseInt(startPage, 10) || 1);
      if (s > detectedMaxPage) {
        throw new Error(`Page ${s} is past the end of the thread (it has ${detectedMaxPage} page${detectedMaxPage === 1 ? '' : 's'})`);
      }
      const e = Math.min(detectedMaxPage, Math.max(s, parseInt(endPage, 10) || detectedMaxPage));
      for (let p = s; p <= e; p++) requested.push(p);
    }
    let targetPages = requested.slice(0, MAX_PAGES_LIMIT);
    pagesPlanned = targetPages.length;

    // The first page was only fetched to find the page count; its links count only when it
    // is one of the requested pages.
    if (targetPages.includes(threadInfo.page)) addPage(firstPage, threadInfo.page);
    targetPages = targetPages.filter((p) => p !== threadInfo.page);

    let previousPageUrl = firstPage.url;
    for (const pNum of targetPages) {
      if (pages.length >= MAX_PAGES_LIMIT || byKey.size >= MAX_LINKS) break;
      const pageUrl = getThreadPageUrl(threadInfo.baseUrl, pNum);
      if (visited.has(pageUrl)) continue;
      visited.add(pageUrl);
      try {
        if (delayMs > 0) await delay(delayMs, signal);
        const page = await fetchPage(pageUrl, { ...fetchOpts, referer: previousPageUrl });
        addPage(page, pNum);
        previousPageUrl = page.url;
      } catch (err) {
        error = failed(err);
        break;
      }
    }
    const crawledPages = new Set(pages.map((p) => p.page));
    hasMorePages = requested.some((p) => !crawledPages.has(p));
    for (const p of requested) {
      if (!crawledPages.has(p)) break;
      readThrough = p;
    }
  } else {
    pagesPlanned = mode === 'single' ? 1 : limit;
    addPage(firstPage, threadInfo.page);

    const sameSiteNext = (html, pageUrl) => {
      const candidate = findNextPage(html, pageUrl);
      return candidate && hostOf(candidate) === siteHost ? candidate : null;
    };
    let next = sameSiteNext(firstPage.html, firstPage.url);
    let lastPage = threadInfo.page;
    let previousPageUrl = firstPage.url;
    while (mode !== 'single' && next && pages.length < limit && !visited.has(next)) {
      visited.add(next);
      let page;
      try {
        if (delayMs > 0) await delay(delayMs, signal);
        page = await fetchPage(next, { ...fetchOpts, referer: previousPageUrl });
      } catch (err) {
        error = failed(err);
        break;
      }
      previousPageUrl = page.url;
      // A thread's own page numbers, so a crawl started on page 27 labels the next one 28.
      const pageNumber = threadInfo.isThread ? parseThreadUrl(page.url).page : pages.length + 1;
      addPage(page, pageNumber);
      lastPage = pageNumber;
      next = sameSiteNext(page.html, page.url);
    }
    readThrough = lastPage;
    hasMorePages = Boolean(next && !visited.has(next)) || (threadInfo.isThread && detectedMaxPage > lastPage);
  }

  // 3. History check
  const allLinks = [...byKey.values()];
  if (ignoreHistory) {
    for (const item of allLinks) item.isNew = true;
  } else {
    markHistory(allLinks);
  }
  const newCount = allLinks.filter((l) => l.isNew).length;

  return {
    pages,
    links: allLinks,
    passwords: [...allPasswords],
    pagePasswords,
    newCount,
    historyCount: allLinks.length - newCount,
    maxPage: detectedMaxPage,
    readThrough,
    threadUrl: threadInfo.isThread ? threadInfo.baseUrl : firstPage.url,
    threadTitle: cleanThreadTitle(firstTitle),
    truncated,
    error,
    // Set when a bot check stopped the crawl part way.
    challengeHost,
    warning,
    cancelled: error === CANCELLED,
    hasMorePages,
  };
}

// --- history ---------------------------------------------------------------------------

// Rows from before the canonical column (and the Python crawler's imported history) get their
// key computed once, in JS, since SQL can't apply canonicalUrl.
let historyKeysReady = false;
function ensureHistoryKeys() {
  if (historyKeysReady) return;
  const rows = db.prepare('SELECT url FROM linkgrabber_history WHERE canonical IS NULL').all();
  if (rows.length) {
    const update = db.prepare('UPDATE linkgrabber_history SET canonical = ? WHERE url = ?');
    db.transaction(() => { for (const r of rows) update.run(canonicalUrl(r.url), r.url); })();
  }
  historyKeysReady = true;
}

// Sets isNew on each link: false when the same file (by canonicalUrl) was sent or copied before.
function markHistory(links) {
  const seen = new Set();
  try {
    ensureHistoryKeys();
    const keys = [...new Set(links.map((l) => canonicalUrl(l.url)))];
    for (let i = 0; i < keys.length; i += 500) {
      const slice = keys.slice(i, i + 500);
      const rows = db.prepare(`SELECT canonical FROM linkgrabber_history WHERE canonical IN (${slice.map(() => '?').join(',')})`).all(...slice);
      for (const r of rows) seen.add(r.canonical);
    }
  } catch (err) {
    console.error(`[linkgrabber] History lookup failed: ${err.message}`);
  }
  for (const l of links) l.isNew = !seen.has(canonicalUrl(l.url));
  return links;
}

function recordCrawledLinks(urls, threadTitle = '', threadUrl = '') {
  const list = cleanUrls(urls);
  if (list.length === 0) return 0;
  const now = new Date().toISOString();
  let count = 0;
  try {
    const insert = db.prepare(`
      INSERT OR IGNORE INTO linkgrabber_history (url, canonical, thread_title, thread_url, discovered_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    db.transaction(() => {
      for (const u of list) {
        const res = insert.run(u, canonicalUrl(u), threadTitle || '', threadUrl || '', now);
        if (res.changes > 0) count++;
      }
    })();
  } catch (err) {
    console.error(`[linkgrabber] Could not record history: ${err.message}`);
  }
  return count;
}

function getHistoryStats() {
  try {
    const row = db.prepare('SELECT COUNT(*) as totalLinks, COUNT(DISTINCT thread_url) as totalThreads FROM linkgrabber_history').get();
    return {
      totalLinks: row?.totalLinks || 0,
      totalThreads: row?.totalThreads || 0,
    };
  } catch {
    return { totalLinks: 0, totalThreads: 0 };
  }
}

function clearHistory() {
  try {
    db.exec('DELETE FROM linkgrabber_history');
    return { ok: true };
  } catch (err) {
    throw new Error(`Failed to clear history: ${err.message}`, { cause: err });
  }
}

// --- senders ---------------------------------------------------------------------------

function cleanUrls(urls) {
  const list = (Array.isArray(urls) ? urls : []).map((u) => resolveUrl(String(u || ''), undefined)).filter(Boolean);
  return [...new Set(list)];
}

// JDownloader's Click'n'Load listener (port 9666).
// In package-per-page mode each package gets its own page's passwords when `pagePasswords`
// ({ [page]: [...] }) is given, and each page is recorded in history as soon as it is accepted.
async function sendToJDownloader(urls, { baseUrl, packageName, passwords, packagePerPage, urlMetadata, pagePasswords, threadUrl = '', autostart = false, fetchImpl = fetch }) {
  if (!baseUrl) throw new Error('JDownloader address is not configured');
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('Invalid JDownloader URL');
  }

  if (parsed.port === '5800') {
    throw new Error(
      `Port 5800 is JDownloader's Web UI (noVNC). Click'n'Load requires port 9666. Map port 9666 in your NAS Docker container (e.g. -p 9666:9666) and configure address as http://${parsed.hostname}:9666`
    );
  }

  const endpoint = new URL('/flash/add', baseUrl).toString();
  const joinPasswords = (pws) => (Array.isArray(pws) ? pws.filter((p) => typeof p === 'string').join(',') : (typeof pws === 'string' ? pws : ''));
  const passwordStr = joinPasswords(passwords);
  const perPagePasswords = pagePasswords && typeof pagePasswords === 'object' && !Array.isArray(pagePasswords) ? pagePasswords : null;

  // Package per page mode
  if (packagePerPage && Array.isArray(urlMetadata) && urlMetadata.length > 0) {
    const metaMap = new Map();
    for (const m of urlMetadata) {
      if (m && m.url) metaMap.set(m.url, m.page || 1);
    }
    const byPage = new Map();
    for (const u of urls) {
      const p = metaMap.get(u) || 1;
      if (!byPage.has(p)) byPage.set(p, []);
      byPage.get(p).push(u);
    }

    let totalSent = 0;
    for (const [pageNum, pageUrls] of byPage) {
      const pkg = packageName ? `[Page ${pageNum}] ${packageName}` : `[Page ${pageNum}]`;
      const body = new URLSearchParams({ urls: pageUrls.join('\r\n'), source: 'yt-dlp-gui' });
      body.set('package', pkg);
      const pagePw = perPagePasswords ? joinPasswords(perPagePasswords[pageNum]) : passwordStr;
      if (pagePw) body.set('passwords', pagePw);
      if (autostart) {
        body.set('autostart', '1');
        body.set('autoconfirm', '1');
        body.set('autoStart', '1');
        body.set('autoConfirm', '1');
      }

      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        const sentNote = totalSent ? ` after ${totalSent} of ${urls.length} links were sent` : '';
        throw new Error(`JDownloader responded with HTTP ${res.status}${sentNote}`);
      }
      recordCrawledLinks(pageUrls, packageName, threadUrl);
      totalSent += pageUrls.length;
      if (byPage.size > 1) await delay(250);
    }
    return { sent: totalSent };
  }

  // Single package mode
  const body = new URLSearchParams({ urls: urls.join('\r\n'), source: 'yt-dlp-gui' });
  if (packageName) body.set('package', packageName);
  if (passwordStr) body.set('passwords', passwordStr);
  if (autostart) {
    body.set('autostart', '1');
    body.set('autoconfirm', '1');
    body.set('autoStart', '1');
    body.set('autoConfirm', '1');
  }

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`JDownloader responded with HTTP ${res.status}`);
  recordCrawledLinks(urls, packageName, threadUrl);
  return { sent: urls.length };
}

async function testJDownloaderConnection(baseUrl, { fetchImpl = fetch } = {}) {
  if (!baseUrl) throw new Error('JDownloader address is not configured');
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('Invalid JDownloader URL');
  }

  // Detect if pointing to noVNC port 5800
  if (parsed.port === '5800') {
    try {
      const res = await fetchImpl(baseUrl, { signal: AbortSignal.timeout(3000) });
      const text = await res.text().catch(() => '');
      if (text.includes('noVNC') || text.includes('JDownloader')) {
        return {
          ok: false,
          isWebUi: true,
          message: `Port 5800 is JDownloader's Web UI (noVNC). Click'n'Load requires port 9666. Map port 9666 in your NAS Docker container (e.g. -p 9666:9666) and configure address as http://${parsed.hostname}:9666.`,
        };
      }
    } catch {
      // Fall through to general test
    }
  }

  const checkUrl = new URL('/jdcheck.js', baseUrl).toString();
  try {
    const res = await fetchImpl(checkUrl, { signal: AbortSignal.timeout(4000) });
    if (res.ok) {
      return { ok: true, message: `Connected to JDownloader (Click'n'Load active on ${parsed.host}).` };
    }
  } catch {
    // Some JDownloader setups reject /jdcheck.js but accept /flash/add
  }

  const addUrl = new URL('/flash/add', baseUrl).toString();
  try {
    const addRes = await fetchImpl(addUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'urls=',
      signal: AbortSignal.timeout(4000),
    });
    if (addRes.ok || addRes.status === 200 || addRes.status === 204) {
      return { ok: true, message: `Connected to JDownloader Click'n'Load on ${parsed.host}.` };
    }
    return { ok: false, message: `JDownloader responded with HTTP ${addRes.status}` };
  } catch (err) {
    return {
      ok: false,
      message: `Could not connect to JDownloader at ${baseUrl}: ${err.message}. If running in Docker on a NAS, ensure port 9666 is mapped and "RemoteAPI: Extern Interface Localhost Only" is disabled in JDownloader Advanced Settings.`,
    };
  }
}

async function sendToAria2(urls, { rpcUrl, secret, dir, fetchImpl = fetch }) {
  if (!rpcUrl) throw new Error('aria2 RPC address is not configured');
  const options = dir ? { dir } : {};
  const calls = urls.map((u) => ({
    methodName: 'aria2.addUri',
    params: [...(secret ? [`token:${secret}`] : []), [u], options],
  }));
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'yt-dlp-gui', method: 'system.multicall', params: [calls] }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(`aria2 responded with HTTP ${res.status}`);
  if (data.error) throw new Error(`aria2: ${data.error.message}`);
  // multicall answers in call order: each entry is [gid] or a fault.
  const results = Array.isArray(data.result) ? data.result : [];
  const failed = results.filter((r) => r && r.faultString).map((r) => r.faultString);
  const accepted = urls.filter((u, i) => results[i] && !results[i].faultString);
  return { sent: results.length - failed.length, failed, accepted };
}

function resolveDirectDownloadUrl(url) {
  if (!url || typeof url !== 'string') return url;
  const pdMatch = url.match(/^https?:\/\/(?:[a-zA-Z0-9-]+\.)?(?:pixeldrain\.com|pixeldra\.in)\/u\/([a-zA-Z0-9_-]+)/i);
  if (pdMatch) {
    return `https://pixeldrain.com/api/file/${pdMatch[1]}?download`;
  }
  return url;
}

// What the forum browser may start from: the login already saved for the host.
function savedCookiesFor(host) {
  return host ? forHost(loadCookies({ useSavedCookies: true, siteHost: host }).cookies, host) : [];
}

module.exports = {
  DEFAULT_MAX_PAGES,
  MAX_PAGES_LIMIT,
  MAX_LINKS,
  parseNetscapeCookies,
  parseCookiesContent,
  cookieHeaderFor,
  cookiesFor,
  savedCookiesFor,
  getCrawlerCookiesStatus,
  saveCrawlerCookies,
  deleteCrawlerCookies,
  extractLinks,
  extractPasswords,
  extractBase64Links,
  stripQuotesAndBots,
  cleanThreadTitle,
  parseThreadUrl,
  getThreadPageUrl,
  detectMaxPage,
  findNextPage,
  unwrapRedirect,
  classify,
  hostOf,
  isKnownHoster,
  siteName,
  canonicalUrl,
  crawl,
  cleanUrls,
  markHistory,
  recordCrawledLinks,
  getHistoryStats,
  clearHistory,
  sendToJDownloader,
  testJDownloaderConnection,
  testSolverConnection,
  sendToAria2,
  resolveDirectDownloadUrl,
};
