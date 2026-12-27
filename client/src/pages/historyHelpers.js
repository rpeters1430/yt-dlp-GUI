const BOT_CHECK_RE = /Sign in to confirm you(?:'|’)re not a bot|confirm you(?:'|’)re not a bot/i;
const AUTH_REQUIRED_RE = /Sign in to confirm your age|age[- ]restricted|inappropriate for some users|members-only content|Join this channel to get access|Private video|requires authentication|login required|HTTP Error 401/i;
const VIDEO_UNAVAILABLE_RE = /Video unavailable|This video (?:has been removed|is no longer available|is not available)|not (?:made this video )?available in your country|blocked it (?:in your country|on copyright grounds)|copyright claim|account associated with this video has been terminated/i;

export function classifyFailure(message) {
  const text = String(message || '');
  if (BOT_CHECK_RE.test(text)) return 'bot_check';
  if (AUTH_REQUIRED_RE.test(text)) return 'auth_required';
  if (VIDEO_UNAVAILABLE_RE.test(text)) return 'unavailable';
  return 'network_or_stalled';
}
