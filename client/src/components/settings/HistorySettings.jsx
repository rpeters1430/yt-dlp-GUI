import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Database, CheckCircle2, AlertCircle } from 'lucide-react';
import { api } from '../../api.js';
import { formatBytes } from '../../format.js';
import ConfirmDialog from '../ConfirmDialog.jsx';

const STATUS_LABELS = { completed: 'completed', failed: 'failed', deleted: 'auto-deleted', queued: 'queued', downloading: 'downloading' };

// Keeps the download history and the app's SQLite database small, which matters most on a NAS.
export default function HistorySettings() {
  const [stats, setStats] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [confirmCompact, setConfirmCompact] = useState(false);

  async function loadStats() {
    setStats(await api.getDatabaseStats());
  }

  useEffect(() => {
    Promise.all([api.getCleanupSettings(), api.getDatabaseStats()])
      .then(([settings, dbStats]) => {
        setForm({ historyDays: settings.historyDays || 0, logDays: settings.logDays || 0 });
        setStats(dbStats);
      })
      .catch((err) => setError(err.message));
  }, []);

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
      const saved = await api.updateCleanupSettings({
        historyDays: Math.max(0, parseInt(form.historyDays, 10) || 0),
        logDays: Math.max(0, parseInt(form.logDays, 10) || 0),
      });
      setForm({ historyDays: saved.historyDays, logDays: saved.logDays });
      setMessage('Saved. These run every night at 3am.');
    });
  }

  function handleCompact() {
    setConfirmCompact(false);
    run(async () => {
      const result = await api.compactDatabase();
      setStats(result.stats);
      setMessage(result.savedBytes > 0
        ? `Database compacted: ${formatBytes(result.savedBytes)} freed.`
        : 'Database compacted. It was already as small as it gets.');
    });
  }

  const statusSummary = stats
    ? Object.entries(stats.downloads.byStatus)
      .sort((a, b) => b[1] - a[1])
      .map(([status, count]) => `${count.toLocaleString()} ${STATUS_LABELS[status] || status}`)
      .join(' · ')
    : '';

  return (
    <section className="panel">
      <div className="panel-header">
        <h2><Database size={16} /> Database</h2>
      </div>
      <p className="panel-description">
        Every download keeps an entry in History, with its yt-dlp log, long after it finishes. On a NAS
        that has run for months, that makes the app&apos;s database big and slow to back up. Clearing
        history never deletes a downloaded file: completed entries are only hidden from History and
        stay in your Library, media-server playlists and podcast feeds.
      </p>

      {!form || !stats ? (
        error ? <div className="alert alert-error"><AlertCircle size={15} />{error}</div> : <div className="empty-state"><div className="spinner" /></div>
      ) : (
        <div className="settings-form">
          <div className="db-stats">
            <div>
              <span className="muted small">Database size</span>
              <strong>{formatBytes(stats.totalBytes)}</strong>
            </div>
            <div>
              <span className="muted small">Download logs</span>
              <strong>{formatBytes(stats.logBytes)}</strong>
            </div>
            <div>
              <span className="muted small">Freed by compacting</span>
              <strong>{formatBytes(stats.reclaimableBytes + stats.walBytes)}</strong>
            </div>
            <div>
              <span className="muted small">History entries</span>
              <strong>{(stats.downloads.total - stats.downloads.hidden).toLocaleString()}</strong>
            </div>
          </div>
          {statusSummary && <span className="muted small">{statusSummary}{stats.downloads.hidden ? ` · ${stats.downloads.hidden.toLocaleString()} cleared but kept for the Library` : ''}</span>}

          <form onSubmit={handleSave} className="settings-form" style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <label className="field-label">
              Clear history older than
              <span className="inline-field">
                <input
                  type="number"
                  min="0"
                  max="3650"
                  style={{ width: '90px' }}
                  value={form.historyDays}
                  onChange={(e) => setForm((f) => ({ ...f, historyDays: e.target.value }))}
                />
                <span>days</span>
              </span>
              <span className="muted small">
                Every night, failed and auto-deleted entries older than this are removed, and completed ones are
                hidden from History. 0 keeps everything.
              </span>
            </label>
            <label className="field-label">
              Drop download logs after
              <span className="inline-field">
                <input
                  type="number"
                  min="0"
                  max="3650"
                  style={{ width: '90px' }}
                  value={form.logDays}
                  onChange={(e) => setForm((f) => ({ ...f, logDays: e.target.value }))}
                />
                <span>days</span>
              </span>
              <span className="muted small">
                Throws away the yt-dlp log of finished downloads after this many days, which is most of the
                database&apos;s size. Failed downloads keep theirs. 0 keeps every log.
              </span>
            </label>
            <div className="options-row" style={{ marginTop: 0 }}>
              <button type="submit" disabled={busy}>Save</button>
              <button type="button" className="btn-secondary" onClick={() => setConfirmCompact(true)} disabled={busy}>
                {busy ? 'Working…' : 'Compact database now'}
              </button>
              <button type="button" className="btn-ghost" onClick={() => run(loadStats)} disabled={busy}>Refresh</button>
            </div>
          </form>
          <span className="muted small">
            To clear entries right now, use <strong>Clear history</strong> on the <Link to="/history">History</Link> page,
            then compact here to hand the space back to the disk.
          </span>

          {message && <div className="alert alert-success"><CheckCircle2 size={15} />{message}</div>}
          {error && <div className="alert alert-error"><AlertCircle size={15} />{error}</div>}
        </div>
      )}
      <ConfirmDialog
        open={confirmCompact}
        title="Compact the database?"
        message="The app pauses while the database is rewritten, from a few seconds up to a minute for a large one. It won't start while anything is downloading."
        confirmLabel="Compact"
        danger={false}
        onCancel={() => setConfirmCompact(false)}
        onConfirm={handleCompact}
      />
    </section>
  );
}
