import React, { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Shield, ShieldOff, Trash2, X } from 'lucide-react';
import { api } from '../api.js';
import Art from '../components/Art.jsx';
import JobLog from '../components/JobLog.jsx';
import ConfirmDialog from '../components/ConfirmDialog.jsx';
import { useDownloads } from '../context/DownloadsContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { parseUtc, shortPath, siteName } from '../format.js';
import { classifyFailure } from './historyHelpers.js';

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
  { value: 'queued', label: 'Queued' },
  { value: 'deleted', label: 'Auto-deleted' },
];
const VALID = new Set([...FILTERS.map((f) => f.value), 'downloading']);
const PAGE_SIZE = 50;

export { classifyFailure };

const FAILURE_CATEGORY_LABELS = {
  all: 'All failures',
  network_or_stalled: 'Transient / Network',
  bot_check: 'Bot check',
  auth_required: 'Auth / Cookies',
  unavailable: 'Unavailable',
};

function rowDate(job) {
  if (job.status === 'queued' || job.status === 'downloading') return 'Now';
  const d = parseUtc(job.updated_at || job.created_at);
  if (!d) return '';
  if (d.toDateString() === new Date().toDateString()) return 'Today';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

function subLine(job) {
  if (job.status === 'failed') return job.error || 'Download failed';
  if (job.status === 'deleted') return 'Removed by auto-delete';
  if (job.filepath) return shortPath(job.filepath);
  if (job.status === 'queued') return job.stage && job.stage !== 'Queued' ? job.stage : 'Waiting in queue';
  if (job.status === 'downloading') return job.stage || `${Math.round(job.percent || 0)}%`;
  return job.url;
}

export default function History() {
  // The filter lives in the URL (?status=failed), so nav links and back/forward change it.
  const [params, setParams] = useSearchParams();
  const statusFilter = VALID.has(params.get('status')) ? params.get('status') : 'all';
  const [failureCategory, setFailureCategory] = useState('all');
  const [failureStats, setFailureStats] = useState({ all: 0, network_or_stalled: 0, bot_check: 0, auth_required: 0, unavailable: 0 });
  const [jobs, setJobs] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [expandedId, setExpandedId] = useState(null);
  const [pendingDelete, setPendingDelete] = useState(null); // { id, label, hasFile }
  const [deleteDiskFile, setDeleteDiskFile] = useState(false);
  const [reload, setReload] = useState(0);
  const [retryingAll, setRetryingAll] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearCompletedOpen, setClearCompletedOpen] = useState(false);
  const [clearChoice, setClearChoice] = useState({ failed: true, deleted: true, completed: false, olderThanDays: '' });
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);
  const [bulkDeleteFiles, setBulkDeleteFiles] = useState(false);
  const { failedCount } = useDownloads();
  const toast = useToast();

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  function chooseFilter(value) {
    setExpandedId(null);
    setSelectedIds(new Set());
    setFailureCategory('all');
    setParams(value === 'all' ? {} : { status: value }, { replace: true });
  }

  // Bumped whenever the search criteria change, so a "Load more" still in flight for the
  // previous criteria is ignored instead of appending the wrong rows.
  const searchGeneration = useRef(0);

  // Search and filtering run on the server, a page at a time, so a long history stays fast.
  useEffect(() => {
    let cancelled = false;
    searchGeneration.current += 1;
    setLoading(true);
    setLoadError('');
    api.searchDownloads({ status: statusFilter, q: debouncedQuery, limit: PAGE_SIZE, offset: 0, category: failureCategory })
      .then((res) => {
        if (cancelled) return;
        setJobs(res.jobs);
        setTotal(res.total);
        if (res.failureCounts) setFailureStats(res.failureCounts);
      })
      .catch((err) => { if (!cancelled) setLoadError(err.message || 'Failed to load history.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [statusFilter, debouncedQuery, reload, failureCategory]);

  async function handleLoadMore() {
    const generation = searchGeneration.current;
    setLoadingMore(true);
    try {
      const res = await api.searchDownloads({ status: statusFilter, q: debouncedQuery, limit: PAGE_SIZE, offset: jobs.length, category: failureCategory });
      if (generation !== searchGeneration.current) return;
      setJobs((prev) => {
        const seen = new Set(prev.map((j) => j.id));
        return prev.concat(res.jobs.filter((j) => !seen.has(j.id)));
      });
      setTotal(res.total);
    } catch (err) {
      if (generation === searchGeneration.current) setLoadError(err.message || 'Failed to load more.');
    } finally {
      if (generation === searchGeneration.current) setLoadingMore(false);
    }
  }

  async function confirmDelete() {
    const { id, hasFile } = pendingDelete;
    const shouldDeleteFile = !!(hasFile && deleteDiskFile);
    setPendingDelete(null);
    setDeleteDiskFile(false);
    try {
      await api.deleteDownload(id, { deleteFile: shouldDeleteFile });
      setJobs((prev) => prev.filter((j) => j.id !== id));
      setTotal((t) => Math.max(0, t - 1));
    } catch (err) {
      toast(err.message || 'Failed to delete download', 'error');
    }
  }

  async function handleToggleProtect(job) {
    try {
      const updated = await api.toggleDownloadProtect(job.id, !job.protected);
      setJobs((prev) => prev.map((j) => (j.id === job.id ? { ...j, ...updated } : j)));
    } catch (err) {
      toast(err.message || 'Failed to update protection', 'error');
    }
  }

  async function handleRetry(job) {
    try {
      const updated = await api.retryDownload(job.id);
      setJobs((prev) => prev.map((j) => (j.id === job.id ? { ...j, ...updated } : j)));
      toast('Queued again');
    } catch (err) {
      toast(err.message || 'Retry failed', { error: true });
    }
  }

  async function handleRetryAll({ transientOnly = false } = {}) {
    setRetryingAll(true);
    try {
      const { retried } = await api.retryFailedDownloads({
        transientOnly,
        category: failureCategory !== 'all' ? failureCategory : null,
      });
      toast(retried ? `Queued ${retried} again` : 'Nothing matching to retry');
      setReload((n) => n + 1);
    } catch (err) {
      toast(err.message || 'Retry failed', { error: true });
    } finally {
      setRetryingAll(false);
    }
  }

  async function handleClearHistory() {
    const statuses = ['completed', 'failed', 'deleted'].filter((s) => clearChoice[s]);
    setClearOpen(false);
    if (statuses.length === 0) return;
    try {
      const { removed, hidden } = await api.clearHistory({ statuses, olderThanDays: Math.max(0, parseInt(clearChoice.olderThanDays, 10) || 0) });
      const parts = [];
      if (removed) parts.push(`removed ${removed}`);
      if (hidden) parts.push(`cleared ${hidden} completed`);
      toast(parts.length ? `History: ${parts.join(', ')}` : 'Nothing matching to clear');
      setExpandedId(null);
      setReload((n) => n + 1);
    } catch (err) {
      toast(err.message || 'Clearing history failed', { error: true });
    }
  }

  async function handleClearCompleted() {
    setClearCompletedOpen(false);
    try {
      const { hidden } = await api.clearHistory({ statuses: ['completed'], olderThanDays: 0 });
      toast(hidden ? `Cleared ${hidden} completed download${hidden === 1 ? '' : 's'} from History` : 'No completed downloads to clear');
      setSelectedIds(new Set());
      setExpandedId(null);
      setReload((n) => n + 1);
    } catch (err) {
      toast(err.message || 'Failed to clear completed history', { error: true });
    }
  }

  function toggleSelect(id) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAll() {
    if (displayedJobs.length === 0) return;
    const allSelected = displayedJobs.every((j) => selectedIds.has(j.id));
    if (allSelected) setSelectedIds(new Set());
    else setSelectedIds(new Set(displayedJobs.map((j) => j.id)));
  }

  async function handleBulkAction(action, { deleteFile = false } = {}) {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    setBulkBusy(true);
    setPendingBulkDelete(false);
    setBulkDeleteFiles(false);
    try {
      const { affected } = await api.bulkDownloadAction({ ids, action, deleteFile });
      const labels = {
        delete: `Removed ${affected}`,
        retry: `Queued ${affected} again`,
        protect: `Protected ${affected}`,
        unprotect: `Unprotected ${affected}`,
      };
      toast(labels[action] || `Updated ${affected}`);
      setSelectedIds(new Set());
      setReload((n) => n + 1);
    } catch (err) {
      toast(err.message || 'Bulk action failed', { error: true });
    } finally {
      setBulkBusy(false);
    }
  }

  const clearCount = ['completed', 'failed', 'deleted'].filter((s) => clearChoice[s]).length;

  const displayedJobs = jobs;
  const selectedJobs = displayedJobs.filter((j) => selectedIds.has(j.id));
  const selectedHasFiles = selectedJobs.some((j) => j.status === 'completed' && !!j.filepath);
  const selectedHasFailed = selectedJobs.some((j) => j.status === 'failed');

  return (
    <>
      <div className="page-title-row">
        <h1>History</h1>
        <span className="mono-meta">{loading ? '' : `${total.toLocaleString()} ${statusFilter === 'all' && !debouncedQuery ? 'total' : 'shown'}`}</span>
      </div>

      <div className="toolbar">
        <input
          className="toolbar-search"
          placeholder="Search by title or site"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search history"
        />
        <div className="chip-row" role="radiogroup" aria-label="Status">
          {FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              role="radio"
              aria-checked={statusFilter === f.value}
              className={`chip${statusFilter === f.value ? ' active' : ''}`}
              onClick={() => chooseFilter(f.value)}
            >
              {f.label}{f.value === 'failed' && failedCount > 0 ? ` ${failedCount}` : ''}
            </button>
          ))}
        </div>
        <button type="button" className="btn-ghost btn-sm" onClick={() => setClearOpen(true)} title="Clear old entries from History">
          <Trash2 size={14} /> Clear history
        </button>
        {statusFilter === 'completed' && total > 0 && (
          <button type="button" className="btn-secondary btn-sm" onClick={() => setClearCompletedOpen(true)} title="Hide all completed entries from History without deleting files">
            Clear completed
          </button>
        )}
        {statusFilter === 'failed' && total > 0 && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {failureStats.unavailable > 0 && failureCategory === 'all' && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => handleRetryAll({ transientOnly: true })}
                disabled={retryingAll}
                title="Retries network/bot/cookie failures while skipping removed or deleted videos"
              >
                {retryingAll ? 'Retrying…' : 'Retry recoverable'}
              </button>
            )}
            <button type="button" className="btn-danger" onClick={() => handleRetryAll({ transientOnly: false })} disabled={retryingAll}>
              {retryingAll ? 'Retrying…' : (failureCategory === 'all' ? 'Retry all failed' : `Retry ${FAILURE_CATEGORY_LABELS[failureCategory]}`)}
            </button>
          </div>
        )}
      </div>

      {statusFilter === 'failed' && failureStats.all > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 14 }}>
          {failureStats.bot_check > 0 && (
            <div className="notice notice-warning" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <span>
                YouTube rejected cookies or IP on <strong>{failureStats.bot_check}</strong> download{failureStats.bot_check === 1 ? '' : 's'} — export a fresh <code>cookies.txt</code> in Settings, then click Retry.
              </span>
              <Link to="/settings?section=cookies" className="btn-secondary btn-sm">Update Cookies</Link>
            </div>
          )}
          <div className="chip-row" role="radiogroup" aria-label="Failure category">
            {Object.entries(FAILURE_CATEGORY_LABELS).map(([cat, label]) => {
              const count = failureStats[cat] || 0;
              if (cat !== 'all' && count === 0) return null;
              return (
                <button
                  key={cat}
                  type="button"
                  role="radio"
                  aria-checked={failureCategory === cat}
                  className={`chip${failureCategory === cat ? ' active' : ''}`}
                  onClick={() => setFailureCategory(cat)}
                >
                  {label} ({count})
                </button>
              );
            })}
          </div>
        </div>
      )}

      {loadError && <div className="notice notice-danger">{loadError}</div>}
      {loading ? (
        <div className="empty-state"><div className="spinner" /></div>
      ) : displayedJobs.length === 0 ? (
        <p className="empty-line">
          {debouncedQuery || statusFilter !== 'all' ? 'Nothing matches. Try a different search or filter.' : 'Downloads you queue will show up here.'}
        </p>
      ) : (
        <div className="rows">
          {selectedIds.size > 0 && (
            <div className="toolbar" style={{ padding: '8px 12px', background: 'var(--surface-2)', border: '1px solid var(--border-strong)', borderRadius: 6, marginBottom: 8 }}>
              <label className="checkbox-label small" style={{ marginRight: 'auto' }}>
                <input
                  type="checkbox"
                  checked={displayedJobs.length > 0 && displayedJobs.every((j) => selectedIds.has(j.id))}
                  onChange={toggleSelectAll}
                />
                <span>{selectedIds.size} selected</span>
              </label>
              {selectedHasFailed && (
                <button type="button" className="btn-secondary btn-sm" disabled={bulkBusy} onClick={() => handleBulkAction('retry')}>
                  Retry selected
                </button>
              )}
              <button type="button" className="btn-ghost btn-sm" disabled={bulkBusy} onClick={() => handleBulkAction('protect')}>
                Protect
              </button>
              <button type="button" className="btn-ghost btn-sm" disabled={bulkBusy} onClick={() => handleBulkAction('unprotect')}>
                Unprotect
              </button>
              <button type="button" className="btn-danger btn-sm" disabled={bulkBusy} onClick={() => { setBulkDeleteFiles(false); setPendingBulkDelete(true); }}>
                Delete selected
              </button>
              <button type="button" className="btn-ghost btn-sm" disabled={bulkBusy} onClick={() => setSelectedIds(new Set())}>
                Cancel
              </button>
            </div>
          )}
          {displayedJobs.map((job) => (
            <div key={job.id} className="history-item">
              <div className="row">
                <input
                  type="checkbox"
                  checked={selectedIds.has(job.id)}
                  onChange={() => toggleSelect(job.id)}
                  aria-label={`Select ${job.title || job.url}`}
                  style={{ flexShrink: 0 }}
                />
                <Art src={job.thumbnail} className="row-thumb history-thumb" />
                <div className="row-main">
                  <div className="row-title">{job.title || job.url}</div>
                  <div className={`row-sub${job.status === 'failed' ? ' text-accent' : ''}`} title={job.filepath || undefined}>{subLine(job)}</div>
                </div>
                <div className="history-cells">
                  <span className="history-site">{siteName(job.extractor) || '—'}</span>
                  <span className={`status-pill status-${job.status}`}>
                    {job.status === 'deleted'
                      ? 'deleted'
                      : job.status === 'failed'
                        ? FAILURE_CATEGORY_LABELS[classifyFailure(job.error)] || 'failed'
                        : job.status}
                  </span>
                  <span className="history-date mono-meta">{rowDate(job)}</span>
                  <div className="history-actions">
                    {job.status === 'failed' && (
                      <button type="button" className="btn-danger btn-sm" onClick={() => handleRetry(job)}>Retry</button>
                    )}
                    {job.watch_id && job.status === 'completed' && (
                      <button
                        type="button"
                        className="icon-plain"
                        onClick={() => handleToggleProtect(job)}
                        title={job.protected ? 'Kept forever · click to allow auto-delete' : 'Keep forever (skip auto-delete)'}
                        aria-label={job.protected ? 'Allow auto-delete' : 'Keep forever'}
                      >
                        {job.protected ? <Shield size={15} /> : <ShieldOff size={15} />}
                      </button>
                    )}
                    <button
                      type="button"
                      className={`btn-ghost btn-sm${expandedId === job.id ? ' active' : ''}`}
                      onClick={() => setExpandedId(expandedId === job.id ? null : job.id)}
                      aria-expanded={expandedId === job.id}
                    >
                      Log
                    </button>
                    <button
                      type="button"
                      className="icon-plain"
                      onClick={() => {
                        setDeleteDiskFile(false);
                        setPendingDelete({
                          id: job.id,
                          label: job.title || job.url,
                          hasFile: job.status === 'completed' && !!job.filepath,
                        });
                      }}
                      aria-label="Delete from history"
                      title="Delete from history"
                    >
                      <X size={15} />
                    </button>
                  </div>
                </div>
              </div>
              {expandedId === job.id && <div className="history-log"><JobLog job={job} /></div>}
            </div>
          ))}
        </div>
      )}
      {!loading && jobs.length > 0 && (
        <div className="list-footer">
          <span className="mono-meta">Showing {displayedJobs.length} of {total}</span>
          {jobs.length < total && (
            <button type="button" className="btn-ghost btn-sm" onClick={handleLoadMore} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          )}
        </div>
      )}

      <ConfirmDialog
        open={clearOpen}
        title="Clear history"
        message="Choose what to clear. Downloaded files are never deleted."
        confirmLabel={clearCount ? 'Clear' : 'Nothing selected'}
        onCancel={() => setClearOpen(false)}
        onConfirm={handleClearHistory}
      >
        <div className="clear-history-options">
          <label>
            <input type="checkbox" checked={clearChoice.failed} onChange={(e) => setClearChoice((c) => ({ ...c, failed: e.target.checked }))} />
            <span>Failed downloads <span className="muted">(removed, so they can&apos;t be retried from here)</span></span>
          </label>
          <label>
            <input type="checkbox" checked={clearChoice.deleted} onChange={(e) => setClearChoice((c) => ({ ...c, deleted: e.target.checked }))} />
            <span>Auto-deleted entries <span className="muted">(their files are already gone)</span></span>
          </label>
          <label>
            <input type="checkbox" checked={clearChoice.completed} onChange={(e) => setClearChoice((c) => ({ ...c, completed: e.target.checked }))} />
            <span>Completed downloads <span className="muted">(hidden from History; files, Library and podcast feeds stay)</span></span>
          </label>
          <span className="inline-field">
            <span>Only entries older than</span>
            <input
              type="number"
              min="0"
              max="3650"
              placeholder="any"
              value={clearChoice.olderThanDays}
              onChange={(e) => setClearChoice((c) => ({ ...c, olderThanDays: e.target.value }))}
              aria-label="Only entries older than this many days"
            />
            <span>days</span>
          </span>
          <span className="muted small">
            Make this automatic in <Link to="/settings?section=history">Settings → History &amp; database</Link>.
          </span>
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={clearCompletedOpen}
        title="Clear completed downloads"
        message="Hide all completed downloads from History? Downloaded files, Library items, and podcast feeds stay untouched."
        confirmLabel="Clear completed"
        onCancel={() => setClearCompletedOpen(false)}
        onConfirm={handleClearCompleted}
      />

      <ConfirmDialog
        open={pendingBulkDelete}
        title="Delete selected downloads"
        message={`Delete ${selectedIds.size} selected item${selectedIds.size === 1 ? '' : 's'} from history?`}
        confirmLabel={selectedHasFiles && bulkDeleteFiles ? 'Delete rows & files' : 'Delete selected'}
        onCancel={() => {
          setPendingBulkDelete(false);
          setBulkDeleteFiles(false);
        }}
        onConfirm={() => handleBulkAction('delete', { deleteFile: bulkDeleteFiles })}
      >
        {selectedHasFiles && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, fontSize: '0.88rem', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={bulkDeleteFiles}
              onChange={(e) => setBulkDeleteFiles(e.target.checked)}
            />
            <span>Also delete downloaded files and sidecars from disk</span>
          </label>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={!!pendingDelete}
        title="Delete from history"
        message={`Delete "${pendingDelete?.label || 'this download'}" from history?`}
        confirmLabel={pendingDelete?.hasFile && deleteDiskFile ? 'Delete row & file' : 'Delete'}
        onCancel={() => {
          setPendingDelete(null);
          setDeleteDiskFile(false);
        }}
        onConfirm={confirmDelete}
      >
        {pendingDelete?.hasFile && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, fontSize: '0.88rem', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={deleteDiskFile}
              onChange={(e) => setDeleteDiskFile(e.target.checked)}
            />
            <span>Also delete downloaded file and sidecars from disk</span>
          </label>
        )}
      </ConfirmDialog>
    </>
  );
}
