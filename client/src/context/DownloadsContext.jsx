import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { api } from '../api.js';

const DownloadsContext = createContext(null);

// The server sends every active job plus the newest finished ones, without each job's log
// and command line (they're large). Live socket updates carry those only when they change,
// so keep any we already have when a row is replaced.
function keepLog(job, old) {
  if (!old || job.log !== undefined || old.log === undefined) return job;
  return { ...job, log: old.log, command_args: old.command_args };
}

function mergeList(prev, list) {
  if (!Array.isArray(list)) return prev;
  const byId = new Map(prev.map((j) => [j.id, j]));
  return list.map((job) => keepLog(job, byId.get(job.id)));
}

// Matches the server's list size: every active job plus the newest finished ones.
const RECENT_FINISHED_LIMIT = 200;
const isActive = (j) => j.status === 'queued' || j.status === 'downloading';

// Drops finished jobs past the limit (the list is newest first), so a dashboard left open
// for days doesn't grow back to the whole history one update at a time.
function pruneFinished(list, limit = RECENT_FINISHED_LIMIT) {
  let finished = 0;
  const kept = list.filter((j) => isActive(j) || ++finished <= limit);
  return kept.length === list.length ? list : kept;
}

function applyUpdate(prev, job) {
  const index = prev.findIndex((j) => j.id === job.id);
  if (index === -1) return pruneFinished([job, ...prev]);
  const next = prev.slice();
  next[index] = keepLog({ ...prev[index], ...job }, prev[index]);
  return pruneFinished(next);
}

function byQueueOrder(a, b) {
  const byPriority = (b.priority || 0) - (a.priority || 0);
  if (byPriority) return byPriority;
  const ta = a.created_at || '';
  const tb = b.created_at || '';
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}

function countStatuses(jobs) {
  const counts = { queued: 0, downloading: 0, completed: 0, failed: 0 };
  for (const j of jobs) counts[j.status] = (counts[j.status] || 0) + 1;
  return counts;
}

export function DownloadsProvider({ children, isAuthenticated }) {
  const [jobs, setJobs] = useState([]);
  // False until the first job list arrives, so pages can show a loading state instead of zeros.
  const [loaded, setLoaded] = useState(false);
  // Status counts across the whole history (the job list only holds the recent part of it).
  const [counts, setCounts] = useState(null);
  const [connected, setConnected] = useState(false);
  const socketRef = useRef(null);
  const watchListenersRef = useRef(new Set());

  const analyzeListenersRef = useRef(new Set());

  const subscribeAnalyzeProgress = useCallback((listener) => {
    analyzeListenersRef.current.add(listener);
    return () => {
      analyzeListenersRef.current.delete(listener);
    };
  }, []);

  // Link grabber events (linkgrabber:progress, linkgrabber:crawl, linkgrabber:watch) go to
  // every listener as (event, payload).
  const linkGrabberListenersRef = useRef(new Set());
  const subscribeLinkGrabber = useCallback((listener) => {
    linkGrabberListenersRef.current.add(listener);
    return () => {
      linkGrabberListenersRef.current.delete(listener);
    };
  }, []);

  const subscribeWatchUpdates = useCallback((listener) => {
    watchListenersRef.current.add(listener);
    return () => {
      watchListenersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (!isAuthenticated) {
      setJobs([]);
      setLoaded(false);
      setCounts(null);
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
      return;
    }

    const applyList = (list) => {
      setJobs((prev) => mergeList(prev, list));
      setLoaded(true);
    };

    // Initial fetch; the socket's jobs:init carries the same list, so whichever lands first wins.
    api.listDownloads().then(applyList).catch(() => {});
    api.getDownloadStats().then(setCounts).catch(() => {});

    // WebSocket connection for real-time updates across all pages. jobs:init is sent again on
    // every (re)connect, so a dropped connection resyncs by itself.
    const socket = io({ path: '/socket.io', withCredentials: true });
    socketRef.current = socket;

    socket.on('connect', () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));
    socket.on('jobs:init', (initialJobs) => applyList(initialJobs || []));
    socket.on('jobs:counts', (next) => { if (next) setCounts(next); });
    socket.on('job:update', (job) => {
      if (!job || !job.id) return;
      setJobs((prev) => applyUpdate(prev, job));
    });
    socket.on('analyze:progress', (event) => {
      for (const fn of analyzeListenersRef.current) {
        try {
          fn(event);
        } catch (_) {}
      }
    });
    socket.on('job:removed', ({ id } = {}) => {
      if (id) setJobs((prev) => prev.filter((j) => j.id !== id));
    });
    for (const event of ['linkgrabber:progress', 'linkgrabber:crawl', 'linkgrabber:watch', 'forum-browser:status']) {
      socket.on(event, (payload) => {
        for (const fn of linkGrabberListenersRef.current) {
          try {
            fn(event, payload);
          } catch (_) {}
        }
      });
    }
    socket.on('watch:update', (updated) => {
      if (!updated) return;
      for (const fn of watchListenersRef.current) {
        try {
          fn(updated);
        } catch (_) {}
      }
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
      setConnected(false);
    };
  }, [isAuthenticated]);

  const hasActiveJobs = jobs.some((j) => j.status === 'queued' || j.status === 'downloading');

  // Fallback while the socket is down and jobs are running, so progress doesn't freeze.
  useEffect(() => {
    if (!isAuthenticated || connected || !hasActiveJobs) return undefined;
    const interval = setInterval(() => {
      api.listDownloads().then((list) => setJobs((prev) => mergeList(prev, list))).catch(() => {});
      api.getDownloadStats().then(setCounts).catch(() => {});
    }, 3000);
    return () => clearInterval(interval);
  }, [isAuthenticated, connected, hasActiveJobs]);

  const activeJobs = useMemo(
    () => jobs.filter((j) => j.status === 'queued' || j.status === 'downloading'),
    [jobs]
  );
  const downloadingJobs = useMemo(
    () => jobs.filter((j) => j.status === 'downloading'),
    [jobs]
  );
  const queuedJobs = useMemo(
    // The order the server starts them in: highest priority first, then oldest first. The
    // job list itself is newest first, so priority alone showed ties in reverse.
    () => jobs.filter((j) => j.status === 'queued').slice().sort(byQueueOrder),
    [jobs]
  );

  const effectiveCounts = useMemo(() => counts || countStatuses(jobs), [counts, jobs]);

  const currentJob = downloadingJobs[0] || activeJobs[0] || null;

  // For the forum browser's live view, which talks to the server over this connection.
  const getSocket = useCallback(() => socketRef.current, []);

  const refreshJobs = useCallback(() => api.listDownloads().then((list) => setJobs((prev) => mergeList(prev, list))).catch(() => {}), []);

  const value = useMemo(() => ({
    jobs,
    setJobs,
    loaded,
    activeJobs,
    downloadingJobs,
    queuedJobs,
    counts: effectiveCounts,
    completedCount: effectiveCounts.completed || 0,
    failedCount: effectiveCounts.failed || 0,
    queuePaused: !!effectiveCounts.paused,
    storage: effectiveCounts.storage || null,
    setCounts,
    currentJob,
    hasActive: activeJobs.length > 0,
    isDownloading: downloadingJobs.length > 0,
    refreshJobs,
    subscribeWatchUpdates,
    subscribeAnalyzeProgress,
    subscribeLinkGrabber,
    getSocket,
    connected,
  }), [
    jobs,
    loaded,
    activeJobs,
    downloadingJobs,
    queuedJobs,
    effectiveCounts,
    currentJob,
    refreshJobs,
    subscribeWatchUpdates,
    subscribeAnalyzeProgress,
    subscribeLinkGrabber,
    getSocket,
    connected,
  ]);

  return (
    <DownloadsContext.Provider value={value}>
      {children}
    </DownloadsContext.Provider>
  );
}

export function useDownloads() {
  const ctx = useContext(DownloadsContext);
  if (!ctx) {
    throw new Error('useDownloads must be used within a DownloadsProvider');
  }
  return ctx;
}
