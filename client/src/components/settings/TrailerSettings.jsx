import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Clapperboard, CheckCircle2, AlertCircle, RefreshCw, Link2, Download } from 'lucide-react';
import { api } from '../../api.js';

const SOURCES = [
  { id: 'radarr', label: 'Radarr', noun: 'movie', placeholder: 'http://192.168.1.10:7878' },
  { id: 'sonarr', label: 'Sonarr', noun: 'series', placeholder: 'http://192.168.1.10:8989' },
];

const STATUS_LABELS = {
  has_trailer: 'Has trailer',
  missing: 'Missing',
  queued: 'Queued',
  downloading: 'Downloading',
  failed: 'Failed',
  no_folder: 'Folder not found',
};

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'missing', label: 'Missing' },
  { id: 'active', label: 'In progress' },
  { id: 'failed', label: 'Failed' },
  { id: 'has_trailer', label: 'Has trailer' },
  { id: 'no_folder', label: 'Folder not found' },
];

const QUALITIES = ['2160', '1440', '1080', '720', '480'];
const PAGE_SIZE = 100;

function matchesFilter(item, filter) {
  if (filter === 'all') return true;
  if (filter === 'active') return item.status === 'queued' || item.status === 'downloading';
  return item.status === filter;
}

function summarize(results) {
  const queued = results.filter((r) => r.result === 'queued').length;
  const problems = results.filter((r) => r.result !== 'queued');
  const first = problems[0];
  return `${queued} trailer${queued === 1 ? '' : 's'} queued${problems.length ? ` · ${problems.length} skipped${first ? ` (${first.title ? `${first.title}: ` : ''}${first.reason})` : ''}` : ''}.`;
}

// Radarr / Sonarr connections and the trailer browser: lists every movie or series with
// whether a trailer is already saved next to it, and queues trailers one at a time or in bulk.
export default function TrailerSettings() {
  const [settings, setSettings] = useState(null);
  const [keys, setKeys] = useState({ radarr: '', sonarr: '' });
  const [source, setSource] = useState('radarr');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [library, setLibrary] = useState(null);
  const [libraryError, setLibraryError] = useState('');
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [filter, setFilter] = useState('missing');
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(PAGE_SIZE);
  const [rowBusy, setRowBusy] = useState(null);
  const [linkFor, setLinkFor] = useState(null);
  const [linkValue, setLinkValue] = useState('');

  useEffect(() => {
    api.getTrailerSettings().then(setSettings).catch((err) => setError(err.message));
  }, []);

  const current = SOURCES.find((s) => s.id === source);
  const connected = !!(settings && settings[source]?.url && settings[source]?.apiKeyConfigured);

  // Each load (and each switch between Radarr and Sonarr) gets a number; a response that
  // arrives after a newer one started is dropped, so a slow Radarr listing can't replace the
  // Sonarr one and have its movie IDs grabbed as series.
  const loadSeq = useRef(0);
  const loadLibrary = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLibraryLoading(true);
    setLibraryError('');
    try {
      const result = await api.listTrailerItems(source);
      if (seq === loadSeq.current) setLibrary({ ...result, source });
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setLibrary(null);
      setLibraryError(err.message);
    } finally {
      if (seq === loadSeq.current) setLibraryLoading(false);
    }
  }, [source]);

  useEffect(() => {
    loadSeq.current += 1;
    setLibraryLoading(false);
    setLibraryError('');
    setLibrary(null);
    setShown(PAGE_SIZE);
    setLinkFor(null);
    if (connected) loadLibrary();
  }, [connected, loadLibrary]);

  // While trailers download, refresh their status now and then.
  const anyActive = !!library?.items.some((i) => i.status === 'queued' || i.status === 'downloading');
  useEffect(() => {
    if (!anyActive) return undefined;
    const timer = setInterval(loadLibrary, 10000);
    return () => clearInterval(timer);
  }, [anyActive, loadLibrary]);

  function updateSource(field, value) {
    setSettings((prev) => ({ ...prev, [source]: { ...prev[source], [field]: value } }));
  }

  async function run(action) {
    setMessage('');
    setError('');
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function handleSave(e) {
    e.preventDefault();
    run(async () => {
      const payload = {
        [source]: { url: settings[source].url || '', ...(keys[source] ? { apiKey: keys[source] } : {}) },
        pathMappings: settings.pathMappings || '',
        quality: settings.quality,
        autoEnabled: !!settings.autoEnabled,
        autoLimit: Number(settings.autoLimit) || 20,
      };
      setSettings(await api.updateTrailerSettings(payload));
      setKeys((prev) => ({ ...prev, [source]: '' }));
      setMessage(`${current.label} settings saved.`);
    });
  }

  function handleTest() {
    run(async () => {
      const result = await api.testTrailerSource({ source, url: settings[source].url || '', apiKey: keys[source] || undefined });
      setMessage(`Connected to ${result.appName}${result.version ? ` ${result.version}` : ''}.`);
    });
  }

  async function grab(ids, opts = {}) {
    if (library?.source !== source) return;
    setMessage('');
    setError('');
    setRowBusy(ids.length === 1 ? ids[0] : 'bulk');
    try {
      const result = await api.grabTrailers({ source, ids, ...opts });
      setMessage(summarize(result.results));
      setLinkFor(null);
      setLinkValue('');
      await loadLibrary();
    } catch (err) {
      setError(err.message);
    } finally {
      setRowBusy(null);
    }
  }

  async function grabAllMissing() {
    setMessage('');
    setError('');
    setRowBusy('bulk');
    try {
      const result = await api.grabMissingTrailers(source, 100);
      setMessage(`${summarize(result.results)}${result.remaining ? ` ${result.remaining} more left — run it again later.` : ''}`);
      await loadLibrary();
    } catch (err) {
      setError(err.message);
    } finally {
      setRowBusy(null);
    }
  }

  async function createFolders(ids) {
    if (library?.source !== source) return;
    setMessage('');
    setError('');
    setRowBusy(ids.length === 1 ? `folder-${ids[0]}` : 'bulk-folders');
    try {
      const result = await api.createTrailerFolders(source, ids);
      const problems = result.results.filter((r) => r.result !== 'created');
      const first = problems[0];
      setMessage(`${result.created} folder${result.created === 1 ? '' : 's'} created${problems.length ? ` · ${problems.length} skipped (${first.title ? `${first.title}: ` : ''}${first.reason})` : ''}.`);
      await loadLibrary();
    } catch (err) {
      setError(err.message);
    } finally {
      setRowBusy(null);
    }
  }

  const filtered = useMemo(() => {
    if (!library) return [];
    const q = query.trim().toLowerCase();
    return library.items.filter((item) => matchesFilter(item, filter) && (!q || item.title.toLowerCase().includes(q)));
  }, [library, filter, query]);

  const counts = useMemo(() => {
    const c = {};
    for (const f of FILTERS) c[f.id] = library ? library.items.filter((i) => matchesFilter(i, f.id)).length : 0;
    return c;
  }, [library]);

  const missingWithFiles = library ? library.items.filter((i) => i.status === 'missing' && i.hasFile).length : 0;
  const creatableFolderIds = library ? library.items.filter((i) => i.canCreateFolder).map((i) => i.id) : [];

  return (
    <>
      <section className="panel">
        <div className="panel-header">
          <h2><Clapperboard size={16} /> Radarr &amp; Sonarr trailers</h2>
        </div>
        <p className="panel-description">
          Downloads trailers for the movies in Radarr and the shows in Sonarr from YouTube and saves them
          where Jellyfin and Plex look for local trailers: <code>Movie (Year)-trailer.mp4</code> next to
          the movie, and a <code>Trailers</code> folder inside each show. Jellyfin picks them up after its
          next library scan; in Plex, make sure local extras are allowed for the library (they are by
          default). Find the API key in Radarr/Sonarr under <em>Settings → General</em>.
        </p>

        <div className="pill-tabs" role="tablist" aria-label="Library" style={{ marginBottom: 14 }}>
          {SOURCES.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={source === s.id}
              className={source === s.id ? 'active' : ''}
              onClick={() => { setSource(s.id); setMessage(''); setError(''); }}
            >
              {s.label}
            </button>
          ))}
        </div>

        {!settings ? (
          error ? <div className="alert alert-error"><AlertCircle size={15} />{error}</div> : <div className="empty-state"><div className="spinner" /></div>
        ) : (
          <form className="settings-form" onSubmit={handleSave}>
            <label className="field-label">
              {current.label} URL
              <input
                type="text"
                placeholder={current.placeholder}
                value={settings[source].url || ''}
                onChange={(e) => updateSource('url', e.target.value)}
              />
            </label>
            <label className="field-label">
              {current.label} API key
              <input
                type="password"
                placeholder={settings[source].apiKeyConfigured ? '••••••••  (saved — enter a new key to replace)' : 'Paste the API key'}
                value={keys[source]}
                onChange={(e) => setKeys((prev) => ({ ...prev, [source]: e.target.value }))}
                autoComplete="off"
              />
            </label>

            <label className="field-label">
              Path mappings (shared by Radarr and Sonarr)
              <textarea
                className="mono-input"
                rows={3}
                placeholder={'/movies => /media/movies\n/tv => /media/tv'}
                value={settings.pathMappings || ''}
                onChange={(e) => setSettings((prev) => ({ ...prev, pathMappings: e.target.value }))}
                spellCheck={false}
              />
              <span className="muted small">
                One per line: the folder as Radarr/Sonarr see it <code>=&gt;</code> the same folder inside this
                app. Leave empty when both mount your media at the same path. This app needs write access there.
              </span>
            </label>

            <div className="watch-fields-row">
              <label className="field-label">
                Trailer quality
                <select value={settings.quality} onChange={(e) => setSettings((prev) => ({ ...prev, quality: e.target.value }))}>
                  {QUALITIES.map((q) => <option key={q} value={q}>Up to {q === '2160' ? '4K' : `${q}p`}</option>)}
                </select>
              </label>
              <label className="field-label">
                Per nightly run
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={settings.autoLimit}
                  onChange={(e) => setSettings((prev) => ({ ...prev, autoLimit: e.target.value }))}
                />
              </label>
            </div>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={!!settings.autoEnabled}
                onChange={(e) => setSettings((prev) => ({ ...prev, autoEnabled: e.target.checked }))}
              />
              Every night, grab trailers for new movies and shows (a few per night, so YouTube isn&apos;t flooded)
            </label>

            <div className="options-row" style={{ marginTop: 0 }}>
              <button type="submit" disabled={busy}>{busy ? 'Working…' : 'Save'}</button>
              <button type="button" className="btn-secondary" onClick={handleTest} disabled={busy}>Test connection</button>
            </div>

            {message && <div className="alert alert-success"><CheckCircle2 size={15} />{message}</div>}
            {error && <div className="alert alert-error"><AlertCircle size={15} />{error}</div>}
          </form>
        )}
      </section>

      {settings && (
        <section className="panel">
          <div className="panel-header">
            <h2><Download size={16} /> {current.label} library</h2>
            {connected && (
              <button type="button" className="btn-ghost" onClick={loadLibrary} disabled={libraryLoading} aria-label="Reload library">
                <RefreshCw size={14} className={libraryLoading ? 'spin-icon' : ''} /> Reload
              </button>
            )}
          </div>

          {!connected ? (
            <p className="muted small">Save a {current.label} URL and API key above to see your {current.noun} library here.</p>
          ) : libraryError ? (
            <div className="alert alert-error"><AlertCircle size={15} />{libraryError}</div>
          ) : !library ? (
            <div className="empty-state"><div className="spinner" /></div>
          ) : (
            <>
              <div className="trailer-toolbar">
                <div className="chip-row">
                  {FILTERS.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      className={`chip${filter === f.id ? ' active' : ''}`}
                      onClick={() => { setFilter(f.id); setShown(PAGE_SIZE); }}
                    >
                      {f.label}<span className="chip-count">{counts[f.id]}</span>
                    </button>
                  ))}
                </div>
                <input
                  type="search"
                  placeholder={`Search ${library.items.length} titles`}
                  value={query}
                  onChange={(e) => { setQuery(e.target.value); setShown(PAGE_SIZE); }}
                />
                <button
                  type="button"
                  className="btn-primary"
                  onClick={grabAllMissing}
                  disabled={rowBusy !== null || missingWithFiles === 0}
                  title="Queues up to 100 at a time"
                >
                  {rowBusy === 'bulk' ? 'Queueing…' : `Grab all missing (${missingWithFiles})`}
                </button>
                {creatableFolderIds.length > 0 && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => createFolders(creatableFolderIds)}
                    disabled={rowBusy !== null}
                    title={`Create the folders ${current.label} hasn't made yet, so their trailers can be saved`}
                  >
                    {rowBusy === 'bulk-folders' ? 'Creating…' : `Create missing folders (${creatableFolderIds.length})`}
                  </button>
                )}
              </div>

              {filtered.length === 0 ? (
                <p className="muted small">Nothing here.</p>
              ) : (
                <ul className="trailer-list">
                  {filtered.slice(0, shown).map((item) => (
                    <li key={item.id} className="trailer-row">
                      {item.poster
                        ? <img className="trailer-poster" src={item.poster} alt="" loading="lazy" referrerPolicy="no-referrer" />
                        : <div className="trailer-poster" aria-hidden="true" />}
                      <div className="trailer-info">
                        <div className="trailer-title">
                          {item.title}{item.year ? <span className="muted"> ({item.year})</span> : null}
                        </div>
                        <div className="trailer-meta">
                          <span className={`trailer-status trailer-status-${item.status}`}>
                            {STATUS_LABELS[item.status] || item.status}
                            {item.status === 'downloading' && item.percent ? ` ${Math.round(item.percent)}%` : ''}
                          </span>
                          {item.trailer && <span className="muted small mono">{item.trailer}</span>}
                          {item.error && <span className="small trailer-error">{item.error}</span>}
                          {item.status === 'no_folder' && (
                            <span className="muted small mono">{item.localPath || item.remotePath}</span>
                          )}
                          {item.status === 'no_folder' && item.folderNote && (
                            <span className="muted small">{item.folderNote}</span>
                          )}
                          {source === 'radarr' && !item.hasFile && item.status !== 'no_folder' && (
                            <span className="muted small">not downloaded yet</span>
                          )}
                        </div>
                        {linkFor === item.id && (
                          <form
                            className="trailer-link-form"
                            onSubmit={(e) => { e.preventDefault(); if (linkValue.trim()) grab([item.id], { videoUrl: linkValue.trim(), force: true }); }}
                          >
                            <input
                              type="url"
                              placeholder="https://www.youtube.com/watch?v=…"
                              value={linkValue}
                              onChange={(e) => setLinkValue(e.target.value)}
                              autoFocus
                            />
                            <button type="submit" className="btn-secondary" disabled={rowBusy !== null || !linkValue.trim()}>Grab</button>
                            <button type="button" className="btn-ghost" onClick={() => setLinkFor(null)}>Cancel</button>
                          </form>
                        )}
                      </div>
                      <div className="trailer-actions">
                        {item.status === 'no_folder' && item.canCreateFolder && (
                          <button type="button" className="btn-secondary" onClick={() => createFolders([item.id])} disabled={rowBusy !== null}>
                            {rowBusy === `folder-${item.id}` ? 'Creating…' : 'Create folder'}
                          </button>
                        )}
                        {(item.status === 'missing' || item.status === 'failed') && (
                          <button type="button" className="btn-secondary" onClick={() => grab([item.id])} disabled={rowBusy !== null}>
                            {rowBusy === item.id ? 'Searching…' : 'Grab'}
                          </button>
                        )}
                        {item.status === 'has_trailer' && (
                          <button type="button" className="btn-ghost" onClick={() => grab([item.id], { force: true })} disabled={rowBusy !== null}>
                            Re-grab
                          </button>
                        )}
                        {item.status !== 'no_folder' && item.status !== 'queued' && item.status !== 'downloading' && (
                          <button
                            type="button"
                            className="btn-ghost"
                            onClick={() => { setLinkFor(item.id); setLinkValue(item.videoUrl || ''); }}
                            title="Use a specific YouTube video as the trailer"
                            aria-label={`Use a specific link for ${item.title}`}
                          >
                            <Link2 size={14} />
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {filtered.length > shown && (
                <div className="options-row">
                  <button type="button" className="btn-secondary" onClick={() => setShown((n) => n + PAGE_SIZE)}>
                    Show more ({filtered.length - shown} left)
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      )}
    </>
  );
}
