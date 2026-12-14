import React from 'react';
import { Globe, FileText, Cpu, Database, Film, Captions, Image, ListVideo, KeyRound, Link2, Sparkles, Search, Check, X, RotateCw } from 'lucide-react';
import { siteName } from '../../format.js';
import { explainAnalyzeError } from '../../analyzeErrors.js';

// Turns a yt-dlp status line into something readable. Order matters: the first match wins.
const STAGES = [
  { test: /^Reading formats|^Using metadata/i, icon: Sparkles, label: 'Finishing up' },
  { test: /^Resolving link/i, icon: Link2, label: 'Resolving the link' },
  { test: /^Extracting URL/i, icon: Globe, label: 'Recognizing the site' },
  { test: /login|cookie|auth|token/i, icon: KeyRound, label: 'Checking sign-in' },
  { test: /player|challenge|\bjs\b|signature|nsig|n param/i, icon: Cpu, label: 'Solving the player challenge' },
  { test: /^Extracting information/i, icon: Search, label: 'Reading video details' },
  { test: /m3u8|mpd|manifest|\bformats?\b/i, icon: Film, label: 'Listing video formats' },
  { test: /subtitle|caption/i, icon: Captions, label: 'Checking subtitles' },
  { test: /thumbnail/i, icon: Image, label: 'Fetching thumbnails' },
  { test: /playlist|page \d+|\btab\b|entries/i, icon: ListVideo, label: 'Reading the playlist' },
  { test: /api|json|graphql|gql|client config|initial data|metadata/i, icon: Database, label: "Asking the site's API" },
  { test: /webpage|html/i, icon: FileText, label: 'Reading the page' },
];

function describe(step) {
  const match = STAGES.find((s) => s.test.test(step.message));
  return match ? { icon: match.icon, label: match.label } : { icon: Search, label: step.message };
}

// The site yt-dlp has matched the link to, once it has said so.
function detectedSite(steps) {
  const step = steps.find((s) => s.source && !['app', 'info', 'generic'].includes(s.source));
  return step ? siteName(step.source) : '';
}

// Collapses runs of the same friendly label ("Asking the site's API" × 4) into one row.
function stepRows(steps) {
  const rows = [];
  for (const step of steps) {
    const { icon, label } = describe(step);
    const last = rows[rows.length - 1];
    if (last && last.label === label) {
      last.count++;
      last.detail = step.message;
    } else {
      rows.push({ key: `${step.at}-${rows.length}`, icon, label, detail: step.message, count: 1 });
    }
  }
  return rows;
}

// Shown in place of the thumbnail while a link is being analyzed: a scanning frame with the
// icon for what yt-dlp is doing right now.
export function AnalyzeArt({ steps = [] }) {
  const current = steps[steps.length - 1];
  const { icon: Icon } = current ? describe(current) : { icon: Search };
  return (
    <div className="analyze-art" aria-hidden="true">
      <div className="analyze-scan" />
      <div className="analyze-orbit" />
      <div className="analyze-icon" key={current ? current.at : 'start'}>
        <Icon size={26} strokeWidth={1.75} />
      </div>
    </div>
  );
}

// The live step list under the link: finished steps get a check, the current one pulses.
export default function AnalyzeSteps({ steps = [] }) {
  const site = detectedSite(steps);
  const visible = stepRows(steps).slice(-4);

  return (
    <div className="analyze-steps" role="status" aria-live="polite">
      <div className="analyze-head">
        <span className="analyze-dot" />
        Analyzing{site ? ` · ${site}` : '…'}
      </div>
      {visible.length === 0 ? (
        <div className="analyze-step current"><Search size={13} /> <span>Starting yt-dlp</span></div>
      ) : (
        <ul>
          {visible.map((row, i) => {
            const isCurrent = i === visible.length - 1;
            const Icon = isCurrent ? row.icon : Check;
            return (
              <li key={row.key} className={`analyze-step${isCurrent ? ' current' : ' done'}`}>
                <Icon size={13} />
                <span>{row.label}{row.count > 1 ? ` ×${row.count}` : ''}</span>
                {isCurrent && row.detail !== row.label && <span className="analyze-detail mono">{row.detail}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function elapsed(item) {
  if (item.startedAt == null || item.failedAt == null) return '';
  const secs = Math.max(0, Math.round((item.failedAt - item.startedAt) / 1000));
  return secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`;
}

// Replaces the step list once an Analyze has stopped: how far it got, the step it stopped
// at, why in plain words, and a way to try again. Download still goes ahead without it.
export function AnalyzeFailure({ item, onRetry }) {
  const { summary, hint, raw } = explainAnalyzeError(item.error, { network: item.errorNetwork });
  const site = detectedSite(item.steps || []);
  const rows = stepRows(item.steps || []).slice(-3);
  const took = elapsed(item);
  const showRaw = raw && !item.errorNetwork && raw !== summary;

  return (
    <div className="analyze-steps analyze-failed" role="alert">
      <div className="analyze-head">
        <span className="analyze-dot" />
        {item.errorNetwork ? 'Lost touch with the server' : 'Analysis stopped'}{took ? ` after ${took}` : ''}{site ? ` · ${site}` : ''}
      </div>
      {rows.length > 0 && (
        <ul>
          {rows.map((row, i) => {
            const isLast = i === rows.length - 1;
            // After a dropped connection the server carried on; this is only the last news of it.
            const stopped = isLast && !item.errorNetwork;
            const Icon = stopped ? X : Check;
            const label = row.label.charAt(0).toLowerCase() + row.label.slice(1);
            return (
              <li key={row.key} className={`analyze-step${stopped ? ' stopped' : ' done'}`}>
                <Icon size={13} />
                <span>{!isLast ? row.label : stopped ? `Stopped while ${label}` : `Last heard: ${label}`}</span>
              </li>
            );
          })}
        </ul>
      )}
      <div className="analyze-reason">{summary}</div>
      {hint && <div className="analyze-hint">{hint}</div>}
      {showRaw && (
        <details className="analyze-raw">
          <summary>yt-dlp output</summary>
          <pre className="mono">{raw}</pre>
        </details>
      )}
      <div className="analyze-retry-row">
        <button type="button" className="btn-ghost btn-sm" onClick={onRetry}>
          <RotateCw size={13} /> Try again
        </button>
        <span className="muted">or Download anyway with your options</span>
      </div>
    </div>
  );
}
