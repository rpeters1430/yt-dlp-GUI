import React, { useEffect, useRef, useState } from 'react';
import Art from '../Art.jsx';
import ProcessingStage from './ProcessingStage.jsx';
import { isProcessingStage } from './processingStage.js';
import JobLog from '../JobLog.jsx';
import ConfirmDialog from '../ConfirmDialog.jsx';
import { api } from '../../api.js';
import { useToast } from '../../context/ToastContext.jsx';
import { formatDuration, parseUtc, siteName } from '../../format.js';
import { useNow } from '../../hooks/useNow.js';
import { smoothDownloadStats } from './downloadStats.js';

export function jobOptions(job) {
  try {
    return JSON.parse(job.options_json || '{}') || {};
  } catch {
    return {};
  }
}

export function isLiveJob(job) {
  return job.is_live === 1 || job.is_live === true;
}

// "2160p · MKV · SponsorBlock" for a queued or running job.
export function jobQualityLine(job) {
  const o = jobOptions(job);
  const audio = job.audio_only === 1 || job.audio_only === true || o.audioOnly;
  const parts = [];
  if (audio) parts.push('Audio');
  else parts.push(job.quality ? `${job.quality}p` : 'Best');
  parts.push(String(job.container || o.container || 'mp4').toUpperCase());
  if (Array.isArray(o.sponsorblockRemove) && o.sponsorblockRemove.length) parts.push('SponsorBlock');
  return parts.join(' · ');
}

// A live job started early to wait for a scheduled or offline stream: yt-dlp is polling,
// nothing is being recorded yet (see queue.js, 'Waiting for stream to go live…').
export function isWaitingForLive(job) {
  return isLiveJob(job) && /^waiting for stream/i.test(job.stage || '');
}

export function isRecording(job) {
  return isLiveJob(job) && job.status === 'downloading' && !isWaitingForLive(job);
}

export function useLiveElapsed(job) {
  const live = isRecording(job);
  const now = useNow(live);
  const since = parseUtc(job.created_at);
  return live && since ? formatDuration((now - since.getTime()) / 1000) : null;
}

function useSmoothedStats(job) {
  const previous = useRef(null);
  const [stats, setStats] = useState(() => ({
    jobId: job?.id,
    speed: job?.speed || null,
    eta: job?.eta || null,
  }));

  // Keyed on the fields the smoother reads, not the job object: socket updates hand over a
  // new object each time, and re-sampling unchanged stats would skew the average.
  const hasJob = Boolean(job);
  const id = job?.id;
  const percent = job?.percent;
  const speed = job?.speed;
  const eta = job?.eta;
  useEffect(() => {
    const next = smoothDownloadStats(previous.current, hasJob ? { id, percent, speed, eta } : null);
    previous.current = next;
    setStats(next);
  }, [hasJob, id, percent, speed, eta]);

  // Avoid showing the prior download's stats for the one render before the effect runs.
  return stats.jobId === job?.id ? stats : { speed: job?.speed || null, eta: job?.eta || null };
}

// The big "Now downloading" panel for the first running download.
export default function NowDownloading({ job, onRemoved }) {
  const [showLog, setShowLog] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const toast = useToast();
  const elapsed = useLiveElapsed(job || {});
  const smoothedStats = useSmoothedStats(job);

  if (!job) {
    return (
      <section className="hero hero-empty">
        <div className="hero-art hero-art-empty">
          <div>
            <div className="hero-empty-title">Nothing downloading</div>
            <div className="hero-empty-sub">Paste a link above, or press ⌘V anywhere on this page.</div>
          </div>
        </div>
      </section>
    );
  }

  const live = isRecording(job);
  const pct = Math.min(100, Math.max(0, job.percent || 0));
  const processing = isProcessingStage(job.stage);
  const finalizing = live && processing;
  const meta = [job.extractor ? siteName(job.extractor) : null, jobQualityLine(job)].filter(Boolean).join(' · ');

  return (
    <section className="hero">
      <div className="hero-row">
        <Art src={job.thumbnail} className="hero-art" label="video thumbnail">
          {live && !processing && <span className="badge badge-live badge-tl">● LIVE {elapsed}</span>}
          {!live && !processing && <div className="art-progress"><div style={{ width: `${pct}%` }} /></div>}
        </Art>
        <div className="hero-info">
          <div className="eyebrow">{processing ? 'PROCESSING' : live ? 'NOW RECORDING' : 'NOW DOWNLOADING'}</div>
          <h2 className="hero-title">{job.title || job.url}</h2>
          <div className="hero-meta">{meta}</div>
          <div className="hero-stats">
            <span className="hero-pct">{processing ? 'Processing' : live ? (elapsed || '0:00') : `${Math.round(pct)}%`}</span>
            <div className="hero-telemetry">
              {!processing && (live ? job.speed : smoothedStats.speed) && (
                <span className="telemetry-badge speed">{live ? job.speed : smoothedStats.speed}</span>
              )}
              {!processing && !live && smoothedStats.eta && (
                <span className="telemetry-badge eta">ETA {smoothedStats.eta}</span>
              )}
              {job.stage && <ProcessingStage job={job} />}
            </div>
          </div>
          {!live && !processing && <div className="progress"><div style={{ width: `${pct}%` }} /></div>}
          <div className="btn-row">
            <button type="button" className="btn-ghost" onClick={() => setShowLog((v) => !v)} aria-expanded={showLog}>
              Command &amp; log
            </button>
            {live && (
              <button type="button" className="btn-danger" disabled={finalizing} onClick={() => setConfirm('stop')}>
                {finalizing ? 'Finalizing…' : 'Stop'}
              </button>
            )}
            <button type="button" className="btn-ghost" onClick={() => setConfirm('remove')}>Remove</button>
          </div>
        </div>
      </div>
      {showLog && <JobLog job={job} />}
      <ConfirmDialog
        open={confirm === 'remove'}
        title="Remove download"
        message={`Stop and remove "${job.title || job.url}"?`}
        confirmLabel="Remove"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null);
          api.deleteDownload(job.id).then(() => onRemoved?.(job.id)).catch((err) => {
            toast(err.message || 'Failed to remove download', 'error');
          });
        }}
      />
      <ConfirmDialog
        open={confirm === 'stop'}
        title="Stop recording"
        message="Stop recording and save the stream captured so far? The finished file stays in your downloads."
        confirmLabel="Stop recording"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null);
          api.stopDownload(job.id).catch((err) => {
            toast(err.message || 'Failed to stop recording', 'error');
          });
        }}
      />
    </section>
  );
}
