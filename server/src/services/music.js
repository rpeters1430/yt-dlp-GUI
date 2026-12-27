const fs = require('fs');
const path = require('path');
const { writeVerifiedTags } = require('./music/tagger');
const ytdlp = require('./ytdlp');
function getQueue() {
  return require('./queue');
}
function getDb() {
  return require('../db');
}
const { randomUUID } = require('crypto');
const { libraryTemplate, renderedPath } = require('./music/library');
const { resolveMusicDir } = require('./ytdlpPaths');

// Only replacing path separators/reserved characters isn't enough: a name that sanitizes to
// exactly ".." (or ".") is still a valid path segment that walks up a directory when joined
// (enqueueMusicDownload uses artist/album names as raw path segments), and both album/artist
// names here can come straight from a client-submitted track object, not just iTunes search
// results. Collapsing an all-dots result to a safe placeholder closes that off.
function sanitizeFilename(name) {
  if (!name) return 'Unknown';
  const cleaned = String(name)
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!cleaned || /^\.+$/.test(cleaned)) return 'Unknown';
  return cleaned;
}

function upgradeArtworkUrl(url, size = 600) {
  if (!url || typeof url !== 'string') return null;
  return url.replace(/\/\d+x\d+bb\./i, `/${size}x${size}bb.`);
}

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'application/json',
        ...(options.headers || {}),
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function classifyRelease(collectionName, trackCount, collectionType) {
  const nameLower = (collectionName || '').toLowerCase();
  const isSingle =
    /\s*-\s*single$/i.test(nameLower) ||
    /\s*-\s*ep$/i.test(nameLower) ||
    (typeof trackCount === 'number' && trackCount > 0 && trackCount <= 3) ||
    collectionType === 'Single';
  return isSingle ? 'single' : 'album';
}

async function getArtistDiscography(artistId) {
  if (!artistId) throw new Error('Artist ID is required');
  const url = `https://itunes.apple.com/lookup?id=${encodeURIComponent(artistId)}&entity=album&limit=200`;
  const data = await fetchJson(url);
  const items = data.results || [];
  if (items.length === 0) throw new Error('Artist not found');

  const artistItem = items.find((i) => i.wrapperType === 'artist') || {
    artistId,
    artistName: 'Unknown Artist',
  };

  const rawCollections = items.filter((i) => i.wrapperType === 'collection');

  const seenKeys = new Set();
  const allReleases = [];
  const albums = [];
  const singles = [];

  for (const c of rawCollections) {
    if (!c.collectionName) continue;
    const normName = c.collectionName.toLowerCase().replace(/\s+/g, ' ').trim();
    const dedupKey = `${normName}|${c.trackCount || 0}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const releaseType = classifyRelease(c.collectionName, c.trackCount, c.collectionType);
    const isSingle = releaseType === 'single';

    const item = {
      id: c.collectionId,
      name: c.collectionName,
      artist: c.artistName,
      artistId: c.artistId,
      artwork: upgradeArtworkUrl(c.artworkUrl100 || c.artworkUrl60, 600),
      thumbnail: c.artworkUrl100 || c.artworkUrl60,
      releaseYear: c.releaseDate ? c.releaseDate.slice(0, 4) : null,
      releaseDate: c.releaseDate || null,
      trackCount: c.trackCount || 0,
      genre: c.primaryGenreName || artistItem.primaryGenreName || null,
      copyright: c.copyright || null,
      isSingle,
      releaseType,
      explicitness: c.collectionExplicitness || null,
    };

    allReleases.push(item);
    if (isSingle) {
      singles.push(item);
    } else {
      albums.push(item);
    }
  }

  const sortByDateDesc = (a, b) => {
    const da = a.releaseDate ? new Date(a.releaseDate).getTime() : 0;
    const db = b.releaseDate ? new Date(b.releaseDate).getTime() : 0;
    return db - da;
  };

  allReleases.sort(sortByDateDesc);
  albums.sort(sortByDateDesc);
  singles.sort(sortByDateDesc);

  const topArtwork = albums[0]?.artwork || singles[0]?.artwork || allReleases[0]?.artwork || null;

  return {
    artist: {
      id: artistItem.artistId,
      name: artistItem.artistName,
      genre: artistItem.primaryGenreName || null,
      artwork: topArtwork,
      url: artistItem.artistLinkUrl || null,
    },
    counts: {
      albums: albums.length,
      singles: singles.length,
      total: allReleases.length,
    },
    albums,
    singles,
    all: allReleases,
  };
}

async function searchArtists(query, limit = 20) {
  const q = String(query || '').trim();
  if (!q) return [];
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=musicArtist&limit=${Math.min(50, Math.max(1, limit))}`;
  const data = await fetchJson(url);
  const results = data.results || [];

  return await Promise.all(
    results.map(async (a) => {
      let artwork = null;
      try {
        const lookup = await fetchJson(`https://itunes.apple.com/lookup?id=${a.artistId}&entity=album&limit=2`);
        const col = (lookup.results || []).find((x) => x.wrapperType === 'collection');
        if (col) {
          artwork = upgradeArtworkUrl(col.artworkUrl100 || col.artworkUrl60, 600);
        }
      } catch (_) {}
      return {
        id: a.artistId,
        name: a.artistName,
        genre: a.primaryGenreName || null,
        linkUrl: a.artistLinkUrl || null,
        artwork,
      };
    })
  );
}

async function searchAlbums(query, limit = 50, { includeArtist = true } = {}) {
  const q = String(query || '').trim();
  if (!q) return { results: [], matchedArtist: null };

  const albumUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=album&limit=${Math.min(50, Math.max(1, limit))}`;
  const artistUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=musicArtist&limit=3`;

  const [albumData, artistData] = await Promise.all([
    fetchJson(albumUrl).catch(() => ({ results: [] })),
    includeArtist ? fetchJson(artistUrl).catch(() => ({ results: [] })) : { results: [] },
  ]);

  const rawResults = albumData.results || [];
  const results = rawResults.map((r) => {
    const releaseType = classifyRelease(r.collectionName, r.trackCount, r.collectionType);
    const isSingle = releaseType === 'single';
    return {
      id: r.collectionId,
      name: r.collectionName,
      artist: r.artistName,
      artistId: r.artistId,
      artwork: upgradeArtworkUrl(r.artworkUrl100 || r.artworkUrl60, 600),
      thumbnail: r.artworkUrl100 || r.artworkUrl60,
      releaseYear: r.releaseDate ? r.releaseDate.slice(0, 4) : null,
      releaseDate: r.releaseDate || null,
      trackCount: r.trackCount || 0,
      genre: r.primaryGenreName || null,
      copyright: r.copyright || null,
      isSingle,
      releaseType,
    };
  });

  const cleanQ = q.toLowerCase().replace(/[^a-z0-9]/g, '');
  let matchedArtist = null;
  const artists = artistData.results || [];

  // An exact name match wins over an earlier partial one.
  for (const wantExact of [true, false]) {
    for (const a of artists) {
      if (!a.artistName) continue;
      const cleanName = a.artistName.toLowerCase().replace(/[^a-z0-9]/g, '');
      const isExact = cleanName === cleanQ;
      const isClose = cleanName.length >= 3 && cleanQ.length >= 3 && (cleanName.includes(cleanQ) || cleanQ.includes(cleanName));

      if (wantExact ? isExact : isClose) {
        matchedArtist = {
          id: a.artistId,
          name: a.artistName,
          genre: a.primaryGenreName || null,
          isExact,
        };
        break;
      }
    }
    if (matchedArtist) break;
  }

  if (matchedArtist) {
    try {
      const disco = await getArtistDiscography(matchedArtist.id);
      matchedArtist.counts = disco.counts;
      matchedArtist.artwork = disco.artist.artwork;
      matchedArtist.albums = disco.albums;
      matchedArtist.singles = disco.singles;
      matchedArtist.all = disco.all;
    } catch (_) {}
  }

  return { results, matchedArtist };
}

async function getAlbumDetails(collectionId) {
  if (!collectionId) throw new Error('Collection ID is required');
  const url = `https://itunes.apple.com/lookup?id=${encodeURIComponent(collectionId)}&entity=song&limit=200`;
  const data = await fetchJson(url);
  const items = data.results || [];
  if (items.length === 0) throw new Error('Album not found');

  const albumItem = items.find((i) => i.wrapperType === 'collection') || items[0];
  const songItems = items.filter((i) => i.wrapperType === 'track');
  if (!songItems.length || (albumItem.trackCount && songItems.length < albumItem.trackCount)) {
    throw new Error('Album track list incomplete');
  }

  const album = {
    id: albumItem.collectionId,
    name: albumItem.collectionName,
    artist: albumItem.artistName,
    artwork: upgradeArtworkUrl(albumItem.artworkUrl100 || albumItem.artworkUrl60, 1000),
    thumbnail: albumItem.artworkUrl100 || albumItem.artworkUrl60,
    releaseYear: albumItem.releaseDate ? albumItem.releaseDate.slice(0, 4) : null,
    releaseDate: albumItem.releaseDate || null,
    trackCount: songItems.length || albumItem.trackCount || 0,
    genre: albumItem.primaryGenreName || null,
    copyright: albumItem.copyright || null,
  };

  const totalDiscs = albumItem.discCount || Math.max(...songItems.map((s) => s.discNumber || 1), 1);
  const tracks = songItems
    .sort((a, b) => (a.discNumber || 1) - (b.discNumber || 1) || (a.trackNumber || 0) - (b.trackNumber || 0))
    .map((t, index) => ({
      catalogTrackId: String(t.trackId || `${collectionId}:${t.discNumber || 1}:${t.trackNumber || index + 1}`),
      metadataSource: 'itunes',
      trackNumber: t.trackNumber || index + 1,
      totalTracks: songItems.filter(s => (s.discNumber || 1) === (t.discNumber || 1)).length,
      discNumber: t.discNumber || 1,
      totalDiscs,
      title: t.trackName,
      artist: t.artistName || album.artist,
      albumArtist: album.artist,
      album: album.name,
      duration: t.trackTimeMillis ? Math.round(t.trackTimeMillis / 1000) : null,
      previewUrl: t.previewUrl || null,
      genre: t.primaryGenreName || album.genre,
      year: album.releaseYear,
      artwork: album.artwork,
      youtubeUrl: null,
      videoId: null,
    }));

  return { album, tracks };
}

async function searchTracks(query, limit = 25) {
  const q = String(query || '').trim();
  if (!q) return [];
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=song&limit=${Math.min(50, Math.max(1, limit))}`;
  const data = await fetchJson(url);
  const results = data.results || [];
  return results.map((t) => ({
    trackNumber: t.trackNumber || 1,
    discNumber: t.discNumber || 1,
    title: t.trackName,
    artist: t.artistName,
    albumArtist: t.artistName,
    album: t.collectionName,
    collectionId: t.collectionId,
    artwork: upgradeArtworkUrl(t.artworkUrl100 || t.artworkUrl60, 600),
    thumbnail: t.artworkUrl100 || t.artworkUrl60,
    duration: t.trackTimeMillis ? Math.round(t.trackTimeMillis / 1000) : null,
    previewUrl: t.previewUrl || null,
    genre: t.primaryGenreName || null,
    releaseYear: t.releaseDate ? t.releaseDate.slice(0, 4) : null,
    youtubeUrl: null,
    videoId: null,
  }));
}

// Lowercased letters and digits only, for comparing titles across punctuation differences.
function compactText(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// The song's own name, without "(feat. X)", "[Remastered]" or " - Live at …" decorations
// that YouTube uploads often word differently.
function coreTitle(title) {
  return compactText(String(title || '').replace(/\s*[([].*?[)\]]/g, '').replace(/\s+-\s+.*$/, ''));
}

function scoreCandidate(c, artist, title, targetDuration) {
  let score = 0;
  if (targetDuration && c.duration) {
    const diff = Math.abs(c.duration - targetDuration);
    if (diff <= 2) score += 60;
    else if (diff <= 5) score += 40;
    else if (diff <= 10) score += 20;
    else if (diff <= 20) score += 5;
    else if (diff > 30 && diff <= 60) score -= 45;
    else if (diff > 60) score -= 100;
  }
  const cTitle = (c.title || '').toLowerCase();
  const cUploader = (c.uploader || '').toLowerCase();
  const artLower = (artist || '').toLowerCase();
  const titLower = (title || '').toLowerCase();
  // Whole words only: "live" must not match "Oliver" or "Alive", nor "cover" "Discover".
  const has = (text, word) => new RegExp(`\\b${word}\\b`).test(text);
  const flagged = (word) => has(cTitle, word) && !has(titLower, word);

  // YouTube auto-generated Topic channels provide the pure record-label studio album audio
  const isTopicChannel = cUploader.includes('topic');
  if (isTopicChannel) score += 55;
  else if (artLower && cUploader.includes(artLower)) score += 30;
  if (cUploader.includes('vevo')) score += 20;

  // Title matching. A result that doesn't name the song is most likely a different track by
  // the same artist (Topic channels upload every song on the album).
  const core = coreTitle(title);
  if (titLower && cTitle.includes(titLower)) score += 25;
  else if (core && !compactText(cTitle).includes(core)) score -= 60;
  if (cTitle.includes('official audio') || cTitle.includes('original audio')) score += 35;
  if (cTitle.includes('provided to youtube')) score += 40;
  if (cTitle.includes('remaster') && titLower.includes('remaster')) score += 10;

  // Music video penalty: music videos often contain sound effects, dialogue, or extended intro scenes
  if (cTitle.includes('music video') || cTitle.includes('official video')) score -= 15;

  // Heavy penalties for non-studio versions
  if (flagged('live')) score -= 50;
  if (flagged('cover')) score -= 60;
  if (has(cTitle, 'karaoke') || flagged('instrumental')) score -= 60;
  if (has(cTitle, 'reaction') || has(cTitle, 'review') || has(cTitle, 'parody')) score -= 100;
  if (has(cTitle, 'slowed') || has(cTitle, 'reverb') || cTitle.includes('bass boosted') || has(cTitle, 'nightcore') || cTitle.includes('8d audio')) score -= 80;
  if (has(cTitle, 'teaser') || has(cTitle, 'trailer') || has(cTitle, 'snippet')) score -= 90;
  if (flagged('clean')) score -= 25;
  if (has(cTitle, 'censored')) score -= 40;

  return score;
}

async function getMatchCandidates(track, limit = 5) {
  const artist = track.artist || '';
  const title = track.title || '';
  const targetDuration = typeof track.duration === 'number' ? track.duration : null;

  const queries = [
    `${artist} - ${title} topic`,
    `${artist} - ${title} official audio`,
    `${artist} ${title}`,
  ];

  // The first two searches almost always fill the candidate list, so run them side by side
  // (each is a yt-dlp process taking seconds); the broad search is only a fallback.
  const candidateMap = new Map();
  const addResults = (results) => {
    for (const item of results || []) {
      if (item && item.id && !candidateMap.has(item.id)) candidateMap.set(item.id, item);
    }
  };
  const search = (q) => ytdlp.searchYouTube(q, 3).catch(() => []);
  (await Promise.all(queries.slice(0, 2).map(search))).forEach(addResults);
  if (candidateMap.size < 6) addResults(await search(queries[2]));

  const list = Array.from(candidateMap.values());
  if (list.length === 0) return [];

  const scored = list.map((c) => ({
    ...c,
    youtubeUrl: c.url,
    videoId: c.id,
    score: scoreCandidate(c, artist, title, targetDuration),
    durationDiff: targetDuration && c.duration ? Math.abs(c.duration - targetDuration) : null,
    isTopic: !!((c.uploader || '').toLowerCase().includes('topic')),
  }));

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

function isConfidentCandidate(candidate, track) {
  const title = compactText(candidate.title);
  const wanted = coreTitle(track.title);
  const artist = compactText(track.artist);
  const identity = compactText(`${candidate.uploader || ''} ${candidate.title || ''}`);
  if (!wanted || !title.includes(wanted) || !artist || !identity.includes(artist)) return false;
  if (candidate.score < 90) return false;
  if (track.duration && candidate.duration && Math.abs(track.duration - candidate.duration) > 10) return false;
  const flags = text => ['live','cover','instrumental','remix','acoustic','remaster','clean','karaoke','slowed','nightcore'].filter(word =>
    new RegExp(`\\b${word}${word === 'remaster' ? '(?:ed)?' : ''}\\b`, 'i').test(text || ''));
  return JSON.stringify(flags(candidate.title)) === JSON.stringify(flags(track.title));
}

async function matchTrackToYouTube(track) {
  const candidates = await getMatchCandidates(track, 5);
  if (candidates.length === 0) {
    throw new Error(`Could not find a YouTube match for "${track.artist || ''} - ${track.title || ''}"`);
  }
  const best = candidates[0];
  if (!isConfidentCandidate(best, track)) {
    throw new Error(`No confident source for "${track.title}". Review matches and select the correct audio manually.`);
  }
  // Close runners-up, tried in turn if the best match won't download (age-restricted,
  // blocked in this country, removed since the search).
  const fallbackUrls = candidates.slice(1)
    .filter((c) => c.youtubeUrl && isConfidentCandidate(c, track) && c.score >= best.score - 30)
    .slice(0, 2)
    .map((c) => c.youtubeUrl);
  return {
    fallbackUrls,
    youtubeUrl: best.youtubeUrl,
    videoId: best.videoId,
    title: best.title,
    duration: best.duration,
    uploader: best.uploader,
    thumbnail: best.thumbnail,
    score: best.score,
    isTopic: best.isTopic,
  };
}

// Resolves an artist name to a canonical YouTube channel URL (preferring their Topic or
// official channel) so Music Watches use a valid yt-dlp channel URL instead of a /results?search_query= page.
async function resolveArtistChannel(artistName) {
  const artist = String(artistName || '').trim();
  if (!artist) throw new Error('Artist name is required');

  const queries = [`${artist} - Topic`, `${artist} official`];
  const results = (await Promise.all(
    queries.map((q) => ytdlp.searchYouTube(q, 5).catch(() => []))
  )).flat();

  const artLower = artist.toLowerCase();
  const topicMatch = results.find((r) => r && r.channelUrl && (r.uploader || '').toLowerCase() === `${artLower} - topic`);
  if (topicMatch) return { url: topicMatch.channelUrl, uploader: topicMatch.uploader, isTopic: true };

  const anyTopic = results.find((r) => r && r.channelUrl && (r.uploader || '').toLowerCase().includes('topic') && (r.uploader || '').toLowerCase().includes(artLower));
  if (anyTopic) return { url: anyTopic.channelUrl, uploader: anyTopic.uploader, isTopic: true };

  const exactUploader = results.find((r) => r && r.channelUrl && (r.uploader || '').toLowerCase() === artLower);
  if (exactUploader) return { url: exactUploader.channelUrl, uploader: exactUploader.uploader, isTopic: false };

  const firstWithChannel = results.find((r) => r && r.channelUrl);
  if (firstWithChannel) return { url: firstWithChannel.channelUrl, uploader: firstWithChannel.uploader || artist, isTopic: false };

  const handle = artist.replace(/[^a-zA-Z0-9._-]/g, '');
  return { url: `https://www.youtube.com/@${handle || 'music'}`, uploader: artist, isTopic: false };
}

async function inspectUrl(url) {
  await ytdlp.assertPublicUrlResolved(url);
  const info = await ytdlp.getInfo(url, { flatPlaylist: true });

  const entries = [];
  function walk(node) {
    if (!node) return;
    if (node.entries && Array.isArray(node.entries)) {
      for (const item of node.entries) walk(item);
    } else if (node.id && (node.url || node.webpage_url || node._type === 'url' || node.title)) {
      entries.push({
        id: node.id,
        title: node.title,
        duration: node.duration,
        thumbnail: node.thumbnails?.[0]?.url || node.thumbnail || null,
        url: node.url || node.webpage_url || `https://www.youtube.com/watch?v=${node.id}`,
        uploader: node.uploader || node.channel || null,
        artist: node.artist || node.creator || null,
        track: node.track || null,
        album: node.album || null,
        trackNumber: node.track_number || null,
        discNumber: node.disc_number || null,
        playlistIndex: entries.length + 1,
      });
    }
  }
  walk(info);

  return {
    id: info.id,
    title: info.title,
    uploader: info.uploader || info.channel || null,
    artist: info.artist || info.creator || null,
    track: info.track || null,
    album: info.album || null,
    thumbnail: info.thumbnail || entries[0]?.thumbnail || null,
    isPlaylist: entries.length > 1,
    trackCount: entries.length,
    entries,
  };
}

async function saveCoverArt(targetDir, artworkUrl) {
  if (!artworkUrl || !targetDir) return;
  const coverPath = path.join(targetDir, 'cover.jpg');
  if (fs.existsSync(coverPath) || fs.existsSync(path.join(targetDir, 'cover.png'))) return;

  const artwork = await fetchArtwork(artworkUrl);
  if (!artwork || fs.existsSync(coverPath)) return;
  try {
    fs.writeFileSync(artwork.mime === 'image/png' ? path.join(targetDir, 'cover.png') : coverPath, artwork.data, {flag:'wx'});
  } catch (err) {
    console.error(`[music] Failed to save cover art: ${err.message}`);
  }
}

// Every track of an album embeds the same artwork, and the album's tracks finish within
// minutes of each other, so recent fetches are shared instead of downloaded per track.
const ARTWORK_CACHE_TTL_MS = 15 * 60 * 1000;
const ARTWORK_CACHE_MAX = 8;
const artworkCache = new Map();

function fetchArtwork(url) {
  if (!url) return Promise.resolve(null);
  const cached = artworkCache.get(url);
  if (cached && cached.expires > Date.now()) return cached.promise;
  artworkCache.delete(url);
  const promise = fetchArtworkUncached(url);
  if (artworkCache.size >= ARTWORK_CACHE_MAX) artworkCache.delete(artworkCache.keys().next().value);
  artworkCache.set(url, { promise, expires: Date.now() + ARTWORK_CACHE_TTL_MS });
  // A failed fetch isn't cached, so the next track tries again.
  promise.then((art) => { if (!art) artworkCache.delete(url); });
  return promise;
}

async function fetchArtworkUncached(url) {
  try {
    let current = url;
    let res;
    for (let redirects = 0; redirects <= 3; redirects++) {
      await ytdlp.assertPublicUrlResolved(current);
      res = await fetch(current, {signal:AbortSignal.timeout(15000), redirect:'manual'});
      if (![301,302,303,307,308].includes(res.status)) break;
      const location = res.headers.get('location');
      await res.body?.cancel();
      if (!location || redirects === 3) throw new Error('Too many artwork redirects');
      current = new URL(location, current).href;
    }
    if (!res.ok) return null;
    const limit = 8 * 1024 * 1024;
    if (Number(res.headers.get('content-length')) > limit) throw new Error('Artwork exceeds 8 MiB');
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > limit) { await res.body.cancel?.().catch(() => {}); throw new Error('Artwork exceeds 8 MiB'); }
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    const png = data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    const jpeg = data.subarray(0,3).equals(Buffer.from([255,216,255]));
    if (!png && !jpeg) throw new Error('Artwork must be JPEG or PNG');
    return { data, mime:png ? 'image/png' : 'image/jpeg' };
  } catch (err) {
    console.error(`[music] Failed to fetch artwork: ${err.message}`);
    return null;
  }
}

// Formats that take cover art as an ffmpeg "attached picture" video stream.
const ATTACHED_PIC_FORMATS = new Set(['mp3', 'm4a', 'flac']);
// Ogg (Opus/Vorbis) has no picture stream; cover art goes in a METADATA_BLOCK_PICTURE comment.
const VORBIS_COMMENT_FORMATS = new Set(['opus', 'ogg']);
const TAGGABLE_FORMATS = new Set([...ATTACHED_PIC_FORMATS, ...VORBIS_COMMENT_FORMATS, 'wav']);

// FLAC picture block (big-endian), base64'd — the Vorbis-comment cover art convention.
function buildMetadataBlockPicture({ data, mime }) {
  const mimeBuf = Buffer.from(mime, 'ascii');
  const desc = Buffer.from('Cover (front)', 'utf8');
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  return Buffer.concat([
    u32(3), // front cover
    u32(mimeBuf.length), mimeBuf,
    u32(desc.length), desc,
    u32(0), u32(0), u32(0), u32(0), // width/height/depth/colors unknown
    u32(data.length), data,
  ]).toString('base64');
}

function buildMusicTags(meta = {}) {
  const tags = {};
  const set = (key, value) => {
    if (value != null && String(value).trim() !== '') tags[key] = String(value).trim();
  };
  set('title', meta.title);
  set('artist', meta.artist);
  set('album_artist', meta.albumArtist || meta.artist);
  set('album', meta.album);
  if (meta.trackNumber) set('track', meta.totalTracks ? `${meta.trackNumber}/${meta.totalTracks}` : meta.trackNumber);
  if (meta.discNumber) set('disc', meta.totalDiscs ? `${meta.discNumber}/${meta.totalDiscs}` : meta.discNumber);
  set('date', meta.year);
  set('genre', meta.genre);
  return tags;
}

// Catalog and watch downloads share the same verified, format-aware Mutagen writer.
// Metadata is applied after extraction, including when yt-dlp keeps native audio unchanged.
async function tagMusicFile(filepath, meta = {}) {
  if (!filepath || !fs.existsSync(filepath)) throw new Error('Music audio file is missing');
  const ext = path.extname(filepath).slice(1).toLowerCase();
  if (!TAGGABLE_FORMATS.has(ext)) throw new Error(`Unsupported music tag format: ${ext}`);
  const artwork = meta.embedArtwork === false ? null : await fetchArtwork(meta.artworkUrl);
  return writeVerifiedTags(filepath, meta, artwork);
}

function getMusicSettings() {
  const keys = ['music_folder', 'music_format', 'music_quality', 'music_save_cover', 'music_naming', 'music_embed_artwork', 'music_library_mode', 'lidarr_enabled'];
  const rows = getDb().prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(',')})`).all(...keys);
  const map = {};
  for (const r of rows) map[r.key] = r.value;

  return {
    musicFolder: map.music_folder || ytdlp.MUSIC_DIR || 'Music',
    // Where that folder actually is on disk, for display.
    musicDir: resolveMusicDir(map.music_folder),
    musicFormat: map.music_format || 'mp3',
    musicQuality: map.music_quality || '320k',
    saveCover: map.music_save_cover !== '0',
    naming: map.music_naming || 'classic',
    embedArtwork: map.music_embed_artwork !== '0',
    libraryMode: map.music_library_mode || (map.lidarr_enabled === '1' ? 'lidarr' : 'standalone'),
  };
}

function updateMusicSettings({ musicFolder, musicFormat, musicQuality, saveCover, naming, embedArtwork, libraryMode }) {
  const upsert = getDb().prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);

  if (naming !== undefined && !['classic','release'].includes(naming)) throw new Error('Invalid music naming mode');
  if (libraryMode !== undefined && !['standalone','lidarr'].includes(libraryMode)) throw new Error('Invalid music library mode');
  if (naming !== undefined) upsert.run('music_naming', naming);
  if (libraryMode !== undefined) upsert.run('music_library_mode', libraryMode);
  if (embedArtwork !== undefined) upsert.run('music_embed_artwork', embedArtwork ? '1' : '0');
  if (musicFolder !== undefined) upsert.run('music_folder', String(musicFolder).trim() || ytdlp.MUSIC_DIR || 'Music');
  if (musicFormat !== undefined) upsert.run('music_format', String(musicFormat).trim() || 'mp3');
  if (musicQuality !== undefined) upsert.run('music_quality', String(musicQuality).trim() || '320k');
  if (saveCover !== undefined) upsert.run('music_save_cover', saveCover ? '1' : '0');

  return getMusicSettings();
}

async function enqueueMusicDownload({
  track,
  audioFormat = 'mp3',
  audioQuality = '320k',
  musicFolder = 'Music',
  saveCover = true,
  extraOptions = {},
  queueImpl = null,
  naming = 'classic',
  embedArtwork = true,
  libraryMode = 'standalone',
}) {
  let youtubeUrl = track.youtubeUrl;
  let matchedInfo;

  if (!youtubeUrl) {
    matchedInfo = await matchTrackToYouTube(track);
    youtubeUrl = matchedInfo.youtubeUrl;
  }
  await ytdlp.assertPublicUrlResolved(youtubeUrl);

  const resolvedBaseDir = resolveMusicDir(musicFolder);

  const finalTemplate = libraryTemplate(resolvedBaseDir, track, naming);
  // Lidarr's download-client emulation must see the expected shared incoming folder.
  // Standalone imports instead stay hidden from media scans until tags are verified.
  const managed = libraryMode === 'standalone' && !extraOptions.lidarrHash;
  const stageId = randomUUID();
  const outputTemplate = managed
    ? path.join(resolvedBaseDir, '.staging', stageId, 'audio.%(ext)s')
    : finalTemplate;
  if (!managed && fs.existsSync(renderedPath(outputTemplate, audioFormat))) {
    throw new Error('Music download destination already exists; choose a different edition or folder');
  }
  fs.mkdirSync(path.dirname(outputTemplate), {recursive:true});

  const activeQueue = queueImpl || getQueue();
  const jobId = activeQueue.enqueue(youtubeUrl, {
    audioOnly: true,
    container: audioFormat || 'mp3',
    quality: null,
    optionsJson: {
      ...extraOptions,
      ...(matchedInfo?.fallbackUrls?.length ? { fallbackUrls: matchedInfo.fallbackUrls } : {}),
      audioQuality: audioQuality || '320k',
      outputTemplate,
      sponsorblockRemove: 'music_offtopic',
      // Deliberately NOT embedThumbnail/embedMetadata: those would tag the file with the raw
      // YouTube title/uploader and the video's thumbnail. queue.js runs tagMusicFile() after
      // the download instead, using the iTunes metadata and album art below.
      isMusicDownload: true,
      musicSaveCover: saveCover,
      musicAutoMatched: !!matchedInfo,
      musicImport: managed ? {finalTemplate, saveCover, batchId:extraOptions.musicBatchId || stageId} : null,
      musicMetadata: {
        ...track,
        albumArtist: track.albumArtist || track.artist,
        year: track.year || track.releaseYear,
        artworkUrl: track.artwork,
        embedArtwork,
        sourceUrl: youtubeUrl,
      },
    },
  });

  return {
    jobId,
    youtubeUrl,
    title: track.title,
    artist: track.artist,
    album: track.album,
    outputTemplate,
  };
}

module.exports = {
  searchAlbums,
  searchArtists,
  getArtistDiscography,
  classifyRelease,
  scoreCandidate,
  getAlbumDetails,
  searchTracks,
  matchTrackToYouTube,
  getMatchCandidates,
  resolveArtistChannel,
  inspectUrl,
  saveCoverArt,
  tagMusicFile,
  buildMusicTags,
  buildMetadataBlockPicture,
  getMusicSettings,
  updateMusicSettings,
  enqueueMusicDownload,
  sanitizeFilename,
  isConfidentCandidate,
};
