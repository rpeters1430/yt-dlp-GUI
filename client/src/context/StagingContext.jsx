import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { defaultDownloadOptions, isWatchableUrl, normalizeUrl } from '../components/DownloadOptionsFields.jsx';
import { getStoredDownloadDefaults, storeDownloadDefaults } from '../prefs.js';
import { useDownloads } from './DownloadsContext.jsx';
import { splitPlaylistVideoUrl } from '../playlistLinks.js';
import { withNetworkRetry } from '../analyzeRetry.js';

// Links pasted on Home wait here ("Ready to download") until they're queued. It lives above
// the routes so the tray survives a trip to another page and back.
const StagingContext = createContext(null);

let nextId = 1;
const MAX_STEPS = 40;
const ANALYZE_CONCURRENCY = 3;

// Ties this tab's Analyze requests to the server's 'analyze:progress' events.
function newAnalyzeId() {
  return `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function parseLinks(text) {
  return String(text || '')
    .split(/\s+/)
    .map((s) => normalizeUrl(s))
    .filter((u) => /^https?:\/\/\S+\.\S+/i.test(u));
}

// The enqueue API's field names for one set of download options.
export function toEnqueuePayload(urls, opts) {
  return {
    urls,
    audioOnly: opts.audioOnly,
    quality: opts.quality,
    container: opts.container,
    subtitles: opts.subtitles,
    subLangs: opts.subLangs,
    embedThumbnail: opts.embedThumbnail,
    embedMetadata: opts.embedMetadata,
    embedChapters: opts.embedChapters,
    sponsorblockRemove: opts.sponsorblock ? opts.sponsorblockCategories : [],
    isLive: opts.isLive,
    liveFromStart: opts.liveFromStart,
    waitForLive: opts.isLive && opts.liveStatus === 'is_upcoming' ? opts.waitForLive : false,
    waitInterval: opts.waitInterval,
    splitLiveChunks: opts.splitLiveChunks,
    liveChunkDuration: opts.liveChunkDuration,
    ...(opts.downloadSections ? { downloadSections: opts.downloadSections } : {}),
  };
}

// Recording start/join behavior only applies to a link that is live (or scheduled).
function withLiveFlags(opts, info) {
  const live = info?.liveStatus === 'is_live';
  const upcoming = info?.liveStatus === 'is_upcoming';
  return {
    ...opts,
    isLive: live || (upcoming && opts.waitForLive),
    liveStatus: live ? 'is_live' : upcoming ? 'is_upcoming' : null,
  };
}

function plural(n, word, many = `${word}s`) {
  return `${n} ${n === 1 ? word : many}`;
}

// What the tray will do with a link once everything is analyzed.
export function stagedAction(item) {
  if (item.loading) return 'loading';
  if (item.watch) return 'watch';
  if (item.dup && !item.forceDuplicate) return 'skip';
  return 'download';
}

export function StagingProvider({ children }) {
  const [staged, setStaged] = useState([]);
  const { subscribeAnalyzeProgress } = useDownloads();
  const [defaults, setDefaultsState] = useState(() => defaultDownloadOptions(getStoredDownloadDefaults() || {}));
  const [committing, setCommitting] = useState(false);
  const pendingAnalyses = useRef([]);
  const activeAnalyses = useRef(0);
  // The tray as of the last render, read by analyze/commit without re-creating them.
  const stagedRef = useRef(staged);
  useEffect(() => {
    stagedRef.current = staged;
  }, [staged]);

  useEffect(() => () => {
    pendingAnalyses.current = [];
  }, []);

  // The saved live-chunk default from Settings applies unless the user already chose one here.
  useEffect(() => {
    if (getStoredDownloadDefaults()) return;
    api.getSettings().then((s) => {
      const mins = parseInt(s?.default_live_chunk_mins, 10);
      if (mins > 0) setDefaultsState((prev) => ({ ...prev, splitLiveChunks: true, liveChunkDuration: mins }));
    }).catch(() => {});
  }, []);

  const setDefaults = useCallback((next) => {
    setDefaultsState(next);
    storeDownloadDefaults(next);
  }, []);

  // Live yt-dlp status lines for links still being analyzed; shown by the tray's animation.
  useEffect(() => subscribeAnalyzeProgress((event) => {
    if (!event || !event.id) return;
    setStaged((prev) => {
      if (!prev.some((it) => it.analyzeId === event.id && it.loading)) return prev;
      return prev.map((it) => (it.analyzeId === event.id && it.loading
        ? { ...it, steps: [...(it.steps || []), { source: event.source, message: event.message, at: event.at }].slice(-MAX_STEPS) }
        : it));
    });
  }), [subscribeAnalyzeProgress]);

  const update = useCallback((id, patch) => {
    setStaged((prev) => {
      const next = prev.map((it) => (it.id === id ? { ...it, ...(typeof patch === 'function' ? patch(it) : patch) } : it));
      stagedRef.current = next;
      return next;
    });
  }, []);

  const drainAnalyses = useCallback(() => {
    async function runWorker() {
      activeAnalyses.current++;
      try {
        while (pendingAnalyses.current.length) {
          const item = pendingAnalyses.current.shift();
          update(item.id, { queuedForAnalysis: false, startedAt: Date.now() });
          try {
            const info = await withNetworkRetry(() => api.getInfo(item.url, item.analyzeId), {
              // The server keeps probing after a dropped connection, so asking again with
              // the same analyzeId rejoins that probe and its progress events.
              shouldStop: () => !stagedRef.current.some((it) => it.id === item.id),
              onRetry: (attempt) => update(item.id, (it) => ({
                steps: [...(it.steps || []), { source: 'app', message: `Connection dropped, reconnecting (${attempt})`, at: Date.now() }].slice(-MAX_STEPS),
              })),
            });
            update(item.id, { loading: false, info });
            if (!info.isPlaylist) {
              api.checkDuplicates([{ url: item.url, id: info.id, extractor: info.extractor }])
                .then(({ duplicates }) => {
                  const dup = duplicates?.[item.url];
                  if (dup) update(item.id, { dup });
                })
                .catch(() => {});
            }
          } catch (err) {
            update(item.id, {
              loading: false,
              error: err.message || 'Could not analyze this link',
              errorNetwork: !!err.network,
              failedAt: Date.now(),
            });
          }
        }
      } finally {
        activeAnalyses.current--;
      }
    }

    while (pendingAnalyses.current.length && activeAnalyses.current < ANALYZE_CONCURRENCY) {
      void runWorker();
    }
  }, [update]);

  const analyze = useCallback((text) => {
    const known = new Set(stagedRef.current.map((it) => it.url));
    const fresh = [];
    for (const link of parseLinks(text)) {
      // A video opened from a playlist downloads just that video; the tray offers the playlist.
      const fromPlaylist = splitPlaylistVideoUrl(link);
      const url = fromPlaylist ? fromPlaylist.videoUrl : link;
      if (known.has(url)) continue;
      known.add(url);
      fresh.push({
        id: nextId++,
        url,
        playlistUrl: fromPlaylist ? fromPlaylist.playlistUrl : null,
        loading: true,
        queuedForAnalysis: true,
        analyzeId: newAnalyzeId(),
        steps: [],
        error: '',
        errorNetwork: false,
        startedAt: null,
        failedAt: null,
        info: null,
        dup: null,
        forceDuplicate: false,
        watchable: isWatchableUrl(url),
        watch: isWatchableUrl(url),
        opts: null,
      });
    }
    if (fresh.length === 0) return 0;
    stagedRef.current = [...stagedRef.current, ...fresh];
    setStaged((prev) => [...prev, ...fresh]);

    pendingAnalyses.current.push(...fresh);
    drainAnalyses();
    return fresh.length;
  }, [drainAnalyses]);

  const remove = useCallback((id) => {
    pendingAnalyses.current = pendingAnalyses.current.filter((item) => item.id !== id);
    setStaged((prev) => {
      const next = prev.filter((it) => it.id !== id);
      stagedRef.current = next;
      return next;
    });
  }, []);
  // Analyzes a link again after it failed, keeping its place and options in the tray.
  const retryAnalysis = useCallback((id) => {
    const item = stagedRef.current.find((it) => it.id === id);
    if (!item || item.loading) return;
    const fresh = {
      ...item,
      loading: true,
      queuedForAnalysis: true,
      analyzeId: newAnalyzeId(),
      steps: [],
      error: '',
      errorNetwork: false,
      startedAt: null,
      failedAt: null,
    };
    const next = stagedRef.current.map((it) => (it.id === id ? fresh : it));
    stagedRef.current = next;
    setStaged(next);
    pendingAnalyses.current.push(fresh);
    drainAnalyses();
  }, [drainAnalyses]);

  const clear = useCallback(() => {
    pendingAnalyses.current = [];
    stagedRef.current = [];
    setStaged([]);
  }, []);

  // Queues downloads (grouped by identical options), sets up Watches, and skips duplicates.
  // Returns the toast text. Links that fail stay in the tray.
  const commit = useCallback(async () => {
    const items = stagedRef.current.filter((it) => !it.loading);
    const groups = new Map();
    const watches = [];
    const skipped = [];
    for (const it of items) {
      const action = stagedAction(it);
      if (action === 'skip') skipped.push(it);
      else if (action === 'watch') watches.push(it);
      else {
        const opts = withLiveFlags(it.opts || defaults, it.info);
        const key = JSON.stringify(opts);
        if (!groups.has(key)) groups.set(key, { opts, items: [] });
        groups.get(key).items.push(it);
      }
    }

    setCommitting(true);
    const done = new Set(skipped.map((it) => it.id));
    let queued = 0;
    let watched = 0;
    let firstError = '';
    try {
      for (const { opts, items: groupItems } of groups.values()) {
        try {
          await api.enqueue(toEnqueuePayload(groupItems.map((it) => it.url), opts));
          queued += groupItems.length;
          for (const it of groupItems) done.add(it.id);
        } catch (err) {
          firstError ||= err.message;
        }
      }
      for (const it of watches) {
        const opts = it.opts || defaults;
        try {
          await api.addWatch({
            url: it.url,
            name: it.info?.title || null,
            channelName: it.info?.uploader || null,
            thumbnail: it.info?.thumbnail || null,
            backfillCount: 'all',
            checkIntervalMins: 360,
            audioOnly: opts.audioOnly,
            quality: opts.quality,
            container: opts.container,
            subtitles: opts.subtitles,
            subLangs: opts.subLangs,
            embedThumbnail: opts.embedThumbnail,
            embedMetadata: opts.embedMetadata,
            embedChapters: opts.embedChapters,
            sponsorblock: opts.sponsorblock,
            sponsorblockCategories: opts.sponsorblock ? opts.sponsorblockCategories : [],
          });
          watched += 1;
          done.add(it.id);
        } catch (err) {
          firstError ||= err.message;
        }
      }
    } finally {
      setCommitting(false);
    }
    setStaged((prev) => prev.filter((it) => !done.has(it.id)));

    const parts = [];
    if (queued) parts.push(`Queued ${queued}`);
    if (watched) parts.push(`watching ${plural(watched, 'playlist')}`);
    if (skipped.length) parts.push(`skipped ${plural(skipped.length, 'duplicate')}`);
    const summary = parts.join(' · ');
    return { summary: summary ? summary.charAt(0).toUpperCase() + summary.slice(1) : '', error: firstError };
  }, [defaults]);

  const value = useMemo(() => ({
    staged, defaults, setDefaults, analyze, retryAnalysis, update, remove, clear, commit, committing,
  }), [staged, defaults, setDefaults, analyze, retryAnalysis, update, remove, clear, commit, committing]);

  return <StagingContext.Provider value={value}>{children}</StagingContext.Provider>;
}

export function useStaging() {
  const ctx = useContext(StagingContext);
  if (!ctx) throw new Error('useStaging must be used within a StagingProvider');
  return ctx;
}
