// Turns why an Analyze stopped into plain words: a short summary, what it means, and what to
// do about it. yt-dlp's own text (often several WARNING/ERROR lines) stays available as `raw`.

const COOKIES_HINT = 'Export fresh cookies from a browser signed in to the site, under Settings → Cookies.';

const KNOWN = [
  {
    test: /Sign in to confirm you.?re not a bot/i,
    summary: 'YouTube asked the server to prove it isn’t a bot',
    hint: `YouTube is blocking the server for now. ${COOKIES_HINT}`,
  },
  {
    test: /confirm your age|age[- ]restricted|inappropriate for some users/i,
    summary: 'This video is age-restricted',
    hint: COOKIES_HINT,
  },
  {
    test: /members[- ]only|join this channel/i,
    summary: 'This video is for channel members only',
    hint: `It needs cookies from an account that is a member. ${COOKIES_HINT}`,
  },
  {
    test: /private video/i,
    summary: 'This video is private',
    hint: 'Only accounts the uploader allowed can see it.',
  },
  {
    test: /not (?:made )?available in your country|geo.?restrict/i,
    summary: 'This video is blocked where the server is',
    hint: 'The site doesn’t offer it in the server’s country.',
  },
  {
    test: /video unavailable|has been removed|no longer available|account .*terminated|does not exist/i,
    summary: 'This video is unavailable',
    hint: 'It was probably removed or made private.',
  },
  {
    test: /HTTP Error 429|Too Many Requests|rate.?limit/i,
    summary: 'The site is rate-limiting the server',
    hint: 'It has had too many requests recently. Wait a few minutes and try again.',
  },
  {
    test: /Unsupported URL/i,
    summary: 'yt-dlp doesn’t recognize this link',
    hint: 'This site or kind of page isn’t supported. Check the link is for a video or playlist.',
  },
  {
    test: /HTTP Error 403|Forbidden/i,
    summary: 'The site refused the request',
    hint: `It may want a signed-in browser. ${COOKIES_HINT}`,
  },
];

// The last "ERROR:" line yt-dlp printed, without its "ERROR: [site] id:" prefix.
function lastErrorLine(message) {
  const lines = String(message || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const errors = lines.filter((l) => /^ERROR:/i.test(l));
  const line = errors.length ? errors[errors.length - 1] : (lines[lines.length - 1] || '');
  return line.replace(/^(?:ERROR|WARNING):\s*/i, '').replace(/^\[[^\]]+\]\s*(?:[\w-]+:\s*)?/, '').trim();
}

export function explainAnalyzeError(message, { network = false } = {}) {
  const raw = String(message || '').trim();
  if (network) {
    return {
      summary: 'Lost the connection to the server',
      hint: 'Your phone stopped hearing back, usually because the screen locked, you switched apps or the network changed. The server may have finished anyway, so Download should still work.',
      raw,
    };
  }
  const timeout = raw.match(/timed out after (\d+)s(?:\.\s*Last step:\s*(.+))?/i);
  if (timeout) {
    return {
      summary: `yt-dlp gave up after ${timeout[1]}s`,
      hint: timeout[2]
        ? `It was stuck at: ${timeout[2].trim()}. The site may be slow, or the server busy. Try again.`
        : 'The site may be slow, or the server busy. Try again.',
      raw,
    };
  }
  if (/^No downloadable formats/i.test(raw)) {
    return { summary: 'No downloadable video or audio was found', hint: raw.replace(/^[^:]*:?\s*/, '') || '', raw };
  }
  const known = KNOWN.find((k) => k.test.test(raw));
  if (known) return { summary: known.summary, hint: known.hint, raw };
  return { summary: lastErrorLine(raw) || 'Something went wrong', hint: '', raw };
}
