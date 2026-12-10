import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Rss, Copy, CheckCircle2, AlertCircle, KeyRound } from 'lucide-react';
import { api } from '../../api.js';
import { copyText } from '../../clipboard.js';
import ConfirmDialog from '../ConfirmDialog.jsx';

// Private RSS feeds for podcast Watches, so episodes can also be followed in a podcast app.
export default function PodcastSettings() {
  const [data, setData] = useState(null);
  const [publicUrl, setPublicUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [confirmRotate, setConfirmRotate] = useState(false);

  async function load() {
    const result = await api.listPodcasts();
    setData(result);
    setPublicUrl(result.publicUrl || '');
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, []);

  const base = (data?.publicUrl || window.location.origin).replace(/\/+$/, '');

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
      await api.updatePodcastSettings({ publicUrl });
      await load();
      setMessage('Saved.');
    });
  }

  function handleCopy(podcast) {
    run(async () => {
      await copyText(`${base}${podcast.feedPath}`);
      setMessage(`Feed link for ${podcast.name} copied.`);
    });
  }

  function handleRotate() {
    setConfirmRotate(false);
    run(async () => {
      await api.rotatePodcastToken();
      await load();
      setMessage('New feed links created. Re-add them in your podcast apps.');
    });
  }

  return (
    <section className="panel">
      <div className="panel-header">
        <h2><Rss size={16} /> Podcast feeds</h2>
      </div>
      <p className="panel-description">
        A Watch set to the <strong>Podcast</strong> media type saves each new episode as tagged audio in a
        folder per show. Point a <strong>Music</strong> library in Jellyfin or Plex at that folder (by
        default <code>downloads/Podcasts</code>) and every show appears as an album you can play
        anywhere. For a podcast app (AntennaPod, Pocket Casts, Overcast, Apple Podcasts), copy a show&apos;s
        private feed link below and add it with <em>Add podcast by URL</em>.
      </p>
      {!data ? (
        error ? <div className="alert alert-error"><AlertCircle size={15} />{error}</div> : <div className="empty-state"><div className="spinner" /></div>
      ) : (
        <div className="settings-form">
          {data.podcasts.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>
              No podcast Watches yet. In <Link to="/watches">Watches</Link>, add a channel and choose
              {' '}<em>Format → Podcast</em>.
            </p>
          ) : (
            <ul className="podcast-feed-list">
              {data.podcasts.map((p) => (
                <li key={p.id}>
                  {p.thumbnail ? <img src={p.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer" /> : null}
                  <div className="podcast-feed-info">
                    <strong>{p.name}</strong>
                    <span className="muted small">
                      {p.episodeCount} episode{p.episodeCount === 1 ? '' : 's'}{p.enabled ? '' : ' · paused'}
                    </span>
                  </div>
                  <button type="button" className="btn-secondary" onClick={() => handleCopy(p)} disabled={busy}>
                    <Copy size={14} /> Copy feed link
                  </button>
                </li>
              ))}
            </ul>
          )}

          <form onSubmit={handleSave} className="settings-form" style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <label className="field-label">
              Public address of this app (optional)
              <input
                type="url"
                placeholder={window.location.origin}
                value={publicUrl}
                onChange={(e) => setPublicUrl(e.target.value)}
              />
              <span className="muted small">
                The address podcast apps use to reach this server, e.g. <code>https://yt.example.com</code> behind
                a reverse proxy. Leave blank to use the address you opened this page with.
              </span>
            </label>
            <div className="options-row" style={{ marginTop: 0 }}>
              <button type="submit" disabled={busy}>Save</button>
              <button type="button" className="btn-ghost" onClick={() => setConfirmRotate(true)} disabled={busy}>
                <KeyRound size={14} /> Reset feed links
              </button>
            </div>
          </form>
          <span className="muted small">
            Each show has its own link. Anyone with it can listen to that show&apos;s episodes without signing in,
            but it doesn&apos;t open any other show. If a link leaks, reset them all.
          </span>

          {message && <div className="alert alert-success"><CheckCircle2 size={15} />{message}</div>}
          {error && <div className="alert alert-error"><AlertCircle size={15} />{error}</div>}
        </div>
      )}
      <ConfirmDialog
        open={confirmRotate}
        title="Reset every podcast feed link?"
        message="Podcast apps subscribed with the current links stop getting new episodes until you add the new links."
        confirmLabel="Reset links"
        onConfirm={handleRotate}
        onCancel={() => setConfirmRotate(false)}
      />
    </section>
  );
}
