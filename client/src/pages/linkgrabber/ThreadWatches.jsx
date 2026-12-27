import React, { useEffect, useRef, useState } from 'react';
import { Eye, LogIn, Pencil, RefreshCw, Trash2, AlertCircle } from 'lucide-react';
import { api } from '../../api.js';
import { relativeTime } from '../../format.js';
import { useToast } from '../../context/ToastContext.jsx';
import { useDownloads } from '../../context/DownloadsContext.jsx';

const TARGETS = [
  { id: 'none', label: 'Just tell me (notification)' },
  { id: 'jdownloader', label: 'Send to JDownloader' },
  { id: 'queue', label: 'Download here (yt-dlp)' },
  { id: 'aria2', label: 'Send to aria2' },
];
const INTERVALS = [[30, 'Every 30 min'], [60, 'Every hour'], [180, 'Every 3 hours'], [360, 'Every 6 hours'], [720, 'Every 12 hours'], [1440, 'Daily']];
const COMMON_HOSTS = ['bunkr', 'gofile', 'pixeldrain', 'mega'];
const EMPTY = { url: '', title: '', lastN: 2, intervalMins: 360, target: 'jdownloader', hostersOnly: true, linkTypes: '', includePattern: '', excludePattern: '', autostart: true, packagePerPage: true };

const targetLabel = (id) => TARGETS.find((t) => t.id === id)?.label || id;
const intervalLabel = (mins) => INTERVALS.find(([m]) => m === mins)?.[1] || `Every ${mins} min`;

// Threads re-crawled on a schedule. `draft` ({ url, title }) opens the form pre-filled, from a
// crawl's "Watch this thread"; `onOpenCrawl` shows a watch's latest crawl.
export default function ThreadWatches({ draft, onDraftUsed, onOpenCrawl, onLogin }) {
  const showToast = useToast();
  const { subscribeLinkGrabber } = useDownloads();
  const [watches, setWatches] = useState(null);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const panelRef = useRef(null);

  useEffect(() => {
    api.listThreadWatches().then(setWatches).catch((err) => setError(err.message));
    return subscribeLinkGrabber((event, watch) => {
      if (event !== 'linkgrabber:watch' || !watch) return;
      setWatches((prev) => (prev ? prev.map((w) => (w.id === watch.id ? watch : w)) : prev));
    });
  }, [subscribeLinkGrabber]);

  useEffect(() => {
    if (!draft) return;
    setForm({ ...EMPTY, url: draft.url, title: draft.title || '' });
    onDraftUsed();
    requestAnimationFrame(() => panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }, [draft, onDraftUsed]);

  const update = (field, parse = (v) => v) => (e) => {
    const value = e.target.type === 'checkbox' ? e.target.checked : parse(e.target.value);
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  function toggleHostChip(host) {
    setForm((prev) => {
      const current = (prev?.linkTypes || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const next = current.includes(host)
        ? current.filter((h) => h !== host)
        : [...current, host];
      return { ...prev, linkTypes: next.join(', ') };
    });
  }

  // `form.id` is set while editing an existing watch.
  function edit(w) {
    setForm({
      id: w.id, url: w.url, title: w.title, lastN: w.lastN, intervalMins: w.intervalMins, target: w.target, hostersOnly: w.hostersOnly,
      linkTypes: w.linkTypes, includePattern: w.includePattern || '', excludePattern: w.excludePattern || '', autostart: w.autostart, packagePerPage: w.packagePerPage,
    });
    requestAnimationFrame(() => panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }

  async function handleSave(e) {
    e.preventDefault();
    setSaving(true);
    try {
      if (form.id) {
        const { id, ...changes } = form;
        const before = watches.find((w) => w.id === id);
        // A title taken from the old thread doesn't describe the new one.
        if (before && changes.url !== before.url && changes.title === before.title) delete changes.title;
        const updated = await api.updateThreadWatch(id, changes);
        setWatches((prev) => prev.map((w) => (w.id === id ? updated : w)));
        setForm(null);
        showToast('Watch updated');
        return;
      }
      const created = await api.addThreadWatch(form);
      setWatches((prev) => [created, ...(prev || [])]);
      setForm(null);
      showToast('Watching the thread; the first check runs within 5 minutes');
    } catch (err) {
      showToast(err.message, { error: true });
    } finally {
      setSaving(false);
    }
  }

  async function patch(watch, changes) {
    try {
      const updated = await api.updateThreadWatch(watch.id, changes);
      setWatches((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
    } catch (err) {
      showToast(err.message, { error: true });
    }
  }

  async function checkNow(watch) {
    try {
      await api.checkThreadWatch(watch.id);
      setWatches((prev) => prev.map((w) => (w.id === watch.id ? { ...w, checking: true } : w)));
    } catch (err) {
      showToast(err.message, { error: true });
    }
  }

  async function remove(watch) {
    if (!window.confirm(`Stop watching ${watch.title || watch.url}?`)) return;
    try {
      await api.deleteThreadWatch(watch.id);
      setWatches((prev) => prev.filter((w) => w.id !== watch.id));
    } catch (err) {
      showToast(err.message, { error: true });
    }
  }

  return (
    <section className="panel" ref={panelRef}>
      <div className="panel-header">
        <h2><Eye size={16} /> Thread watches</h2>
        {!form && <button type="button" className="btn-secondary small" onClick={() => setForm({ ...EMPTY })}>Add watch</button>}
      </div>
      <p className="panel-description">
        Re-crawls a thread&apos;s last couple of pages on a schedule and crawls new pages automatically as they appear.
        Links matching your chosen link types are sent directly to your download client with auto-downloading enabled.
      </p>

      {form && (
        <form className="lg-watch-form" onSubmit={handleSave}>
          <label className="field-label lg-watch-url">
            Thread URL
            <input className="mono" type="url" required value={form.url} onChange={update('url')} placeholder="https://forum.example/threads/name.123/" />
          </label>
          {form.id && (
            <label className="field-label lg-watch-full">
              Title
              <input type="text" maxLength={200} value={form.title} onChange={update('title')} placeholder="Taken from the thread when blank" />
            </label>
          )}
          <label className="field-label lg-watch-full">
            Link types to auto-send
            <input
              type="text"
              value={form.linkTypes}
              onChange={update('linkTypes')}
              placeholder="e.g. bunkr, gofile (leave blank for all)"
            />
            <span className="lg-inline small muted" style={{ marginTop: 6, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <span>Quick add:</span>
              {COMMON_HOSTS.map((h) => {
                const active = (form.linkTypes || '').toLowerCase().split(',').map((s) => s.trim()).includes(h);
                return (
                  <button
                    key={h}
                    type="button"
                    className={`chip small${active ? ' active' : ''}`}
                    onClick={() => toggleHostChip(h)}
                  >
                    {h}
                  </button>
                );
              })}
            </span>
          </label>
          <label className="field-label">
            Include URLs (regex)
            <input
              type="text"
              value={form.includePattern || ''}
              onChange={update('includePattern')}
              placeholder="e.g. 1080p|flac (optional)"
            />
          </label>
          <label className="field-label">
            Exclude URLs (regex)
            <input
              type="text"
              value={form.excludePattern || ''}
              onChange={update('excludePattern')}
              placeholder="e.g. sample|trailer (optional)"
            />
          </label>
          <label className="field-label">
            Pages to check (last couple)
            <input
              type="number"
              min={1}
              max={10}
              value={form.lastN}
              onChange={update('lastN', Number)}
              title="Checks the last N pages, plus automatically crawls new pages as the thread grows"
            />
          </label>
          <label className="field-label">
            How often
            <select value={form.intervalMins} onChange={update('intervalMins', Number)}>
              {!INTERVALS.some(([m]) => m === form.intervalMins) && <option value={form.intervalMins}>{intervalLabel(form.intervalMins)}</option>}
              {INTERVALS.map(([mins, label]) => <option key={mins} value={mins}>{label}</option>)}
            </select>
          </label>
          <label className="field-label">
            New links
            <select value={form.target} onChange={update('target')}>
              {TARGETS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          </label>
          <label className="checkbox-label" title="Automatically start downloading links in JDownloader, aria2, or yt-dlp queue">
            <input type="checkbox" checked={form.autostart} onChange={update('autostart')} />
            Auto-download in client
          </label>
          <label className="checkbox-label">
            <input type="checkbox" checked={form.hostersOnly} disabled={Boolean(form.linkTypes.trim())} onChange={update('hostersOnly')} />
            File hosts only{form.linkTypes.trim() ? ' (link types decide instead)' : ''}
          </label>
          {form.target === 'jdownloader' && (
            <label className="checkbox-label">
              <input type="checkbox" checked={form.packagePerPage} onChange={update('packagePerPage')} />
              Package per page
            </label>
          )}
          <span className="lg-card-actions">
            <button type="submit" disabled={saving}>{saving ? 'Saving…' : form.id ? 'Save' : 'Watch'}</button>
            <button type="button" className="btn-ghost" onClick={() => setForm(null)}>Cancel</button>
          </span>
        </form>
      )}

      {error && <div className="alert alert-error"><AlertCircle size={15} />{error}</div>}
      {watches && watches.length === 0 && !form && <p className="muted small">No threads watched yet. Crawl one and choose &quot;Watch this thread&quot;, or add one here.</p>}

      {watches && watches.length > 0 && (
        <ul className="lg-cards">
          {watches.map((w) => {
            const statusClass = w.checking ? 'checking' : !w.enabled ? 'paused' : w.lastError ? 'error' : 'ok';
            return (
              <li key={w.id} className="lg-card">
                <button type="button" className="lg-card-open lg-card-main" onClick={() => w.lastCrawlId && onOpenCrawl(w.lastCrawlId)} disabled={!w.lastCrawlId}
                  title={w.lastCrawlId ? 'Show the latest check\'s links' : undefined}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className={`watch-status-dot ${statusClass}`} title={w.checking ? 'Checking now' : !w.enabled ? 'Paused' : w.lastError ? 'Error on last check' : 'Active'} />
                    <span className="lg-card-title">{w.title || w.url}</span>
                  </div>
                  <div className="watch-badges">
                    <span className="watch-badge watch-badge-cadence">{intervalLabel(w.intervalMins)}</span>
                    <span className="watch-badge">Last {w.lastN} p. + new</span>
                    <span className="watch-badge">{targetLabel(w.target)}{w.autostart ? ' (Auto)' : ''}</span>
                    {w.linkTypes ? <span className="watch-badge watch-badge-types">{w.linkTypes}</span> : (w.hostersOnly ? <span className="watch-badge">File hosts</span> : null)}
                    {w.includePattern && <span className="watch-badge">+{w.includePattern}</span>}
                    {w.excludePattern && <span className="watch-badge">-{w.excludePattern}</span>}
                  </div>
                  <span className="muted small">
                    {w.checking ? 'Checking now…' : w.lastCheckedAt ? `Checked ${relativeTime(w.lastCheckedAt)}: ${w.lastNewCount ?? 0} new` : 'Not checked yet'}
                    {!w.enabled ? ' · paused' : ''}
                  </span>
                  {w.lastError && <span className="small lg-error">{w.lastError}</span>}
                </button>
              <span className="lg-card-actions">
                {/Forum logins/.test(w.lastError || '') && (
                  <button type="button" className="btn-secondary small" onClick={() => onLogin(w.url)}><LogIn size={14} /> Log in</button>
                )}
                <label className="checkbox-label small">
                  <input type="checkbox" checked={w.enabled} onChange={(e) => patch(w, { enabled: e.target.checked })} />
                  On
                </label>
                <select value={w.target} onChange={(e) => patch(w, { target: e.target.value })} aria-label="Where new links go">
                  {TARGETS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
                <button type="button" className="btn-ghost small" onClick={() => checkNow(w)} disabled={w.checking}>
                  <RefreshCw size={14} /> Check now
                </button>
                <button type="button" className="btn-ghost small" onClick={() => edit(w)} aria-label="Edit this watch">
                  <Pencil size={14} />
                </button>
                <button type="button" className="btn-ghost small" onClick={() => remove(w)} aria-label="Stop watching">
                  <Trash2 size={14} />
                </button>
              </span>
            </li>
          );
        })}
        </ul>
      )}
    </section>
  );
}
