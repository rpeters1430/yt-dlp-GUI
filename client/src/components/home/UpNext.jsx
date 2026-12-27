import ProcessingStage from './ProcessingStage.jsx';
import { isProcessingStage } from './processingStage.js';
import React, { useState } from 'react';
import { X, ArrowUpToLine, Pause, Play } from 'lucide-react';
import Art from '../Art.jsx';
import ConfirmDialog from '../ConfirmDialog.jsx';
import { api } from '../../api.js';
import { siteName } from '../../format.js';
import { useToast } from '../../context/ToastContext.jsx';
import { isLiveJob, isRecording, isWaitingForLive, jobOptions, jobQualityLine, useLiveElapsed } from './NowDownloading.jsx';

function chunkLabel(job) {
  const o = jobOptions(job);
  const mins = job.live_chunk_mins || (o.splitLiveChunks ? parseInt(o.liveChunkDuration, 10) || 0 : 0);
  if (!mins) return null;
  return `${mins >= 60 ? `${mins / 60}h` : `${mins}m`} chunks`;
}

export function UpNextCard({ job, onRemoved }) {
  const [confirm, setConfirm] = useState(null);
  const [stopping, setStopping] = useState(false);
  const [prioritizing, setPrioritizing] = useState(false);
  const toast = useToast();
  const elapsed = useLiveElapsed(job);
  const live = isRecording(job);
  const waiting = isWaitingForLive(job);
  const processing = job.status === 'downloading' && isProcessingStage(job.stage);
  const running = job.status === 'downloading' && !isLiveJob(job) && !processing;
  const pct = Math.min(100, Math.max(0, job.percent || 0));
  const site = siteName(job.extractor);
  const finalizing = live && (stopping || isProcessingStage(job.stage));

  let meta;
  if (processing) meta = 'Processing';
  else if (waiting) meta = ['Waiting for live', site, chunkLabel(job)].filter(Boolean).join(' · ');
  else if (live) meta = [site, jobQualityLine(job).split(' · ')[0], chunkLabel(job)].filter(Boolean).join(' · ');
  else if (running) meta = [`${Math.round(pct)}%`, job.speed].filter(Boolean).join(' · ');
  else meta = ['Queued', site, jobQualityLine(job).replace(' · ', ' ')].filter(Boolean).join(' · ');

  async function handlePrioritize() {
    setPrioritizing(true);
    try {
      await api.prioritizeDownload(job.id);
      toast('Moved to top of queue');
    } catch (err) {
      toast(err.message || 'Could not prioritize download', { error: true });
    } finally {
      setPrioritizing(false);
    }
  }

  return (
    <div className="up-card">
      <Art src={job.thumbnail} className="up-art">
        {live && !processing && <span className="badge badge-live badge-tl">● LIVE {elapsed}</span>}
        <button type="button" className="art-x" onClick={() => setConfirm('remove')} aria-label="Remove">
          <X size={13} />
        </button>
        {running && <div className="art-progress"><div style={{ width: `${pct}%` }} /></div>}
      </Art>
      <div className="up-title">{job.title || job.url}</div>
      <div className="up-meta-row">
        {job.status === 'downloading' && isProcessingStage(job.stage) && <ProcessingStage job={job} />}
        <span className="mono-meta">{job.status === 'queued' && job.stage && job.stage !== 'Queued' ? job.stage : meta}</span>
        {job.status === 'queued' && !waiting && (
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={prioritizing}
            onClick={handlePrioritize}
            title="Move to top of queue (Download next)"
            aria-label="Download next"
          >
            <ArrowUpToLine size={12} /> Next
          </button>
        )}
        {live && (
          <button type="button" className="btn-danger btn-xs" disabled={finalizing} onClick={() => setConfirm('stop')}>
            {finalizing ? 'Finalizing…' : 'Stop'}
          </button>
        )}
      </div>
      <ConfirmDialog
        open={confirm === 'remove'}
        title="Remove download"
        message={`Remove "${job.title || job.url}" from the queue?`}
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
        message={`Stop recording and save the stream captured so far${elapsed ? ` (${elapsed})` : ''}?${chunkLabel(job) ? ` It will be split into ${chunkLabel(job)}.` : ''}`}
        confirmLabel="Stop recording"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null);
          setStopping(true);
          api.stopDownload(job.id).catch((err) => {
            setStopping(false);
            toast(err.message || 'Failed to stop recording', 'error');
          });
        }}
      />
    </div>
  );
}

export default function UpNext({ jobs, onRemoved, queuePaused = false, onTogglePause }) {
  if (jobs.length === 0) return null;
  const running = jobs.filter((j) => j.status === 'downloading' && !isLiveJob(j)).length;
  const recording = jobs.filter(isRecording).length;
  const waiting = jobs.filter((j) => j.status === 'queued' || isWaitingForLive(j)).length;
  const summary = [
    queuePaused ? 'Queue paused' : null,
    running ? `${running} more running` : null,
    recording ? `${recording} recording` : null,
    waiting ? `${waiting} waiting` : null,
  ].filter(Boolean).join(' · ');

  return (
    <section>
      <div className="section-head">
        <h2>Up next</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="mono-meta">{summary}</span>
          {onTogglePause && (
            <button type="button" className="btn-ghost btn-sm" onClick={onTogglePause}>
              {queuePaused ? <><Play size={13} /> Resume queue</> : <><Pause size={13} /> Pause queue</>}
            </button>
          )}
        </div>
      </div>
      <div className="up-grid">
        {jobs.slice(0, 24).map((job) => <UpNextCard key={job.id} job={job} onRemoved={onRemoved} />)}
      </div>
      {jobs.length > 24 && <p className="mono-meta" style={{ marginTop: 12 }}>+{jobs.length - 24} more queued</p>}
    </section>
  );
}
