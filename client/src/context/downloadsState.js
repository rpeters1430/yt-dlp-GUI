// Pure state helpers for DownloadsContext: keeps log/command_args across partial socket
// updates, caps finished items, and maintains deterministic queue ordering.

export const RECENT_FINISHED_LIMIT = 200;

export const isActiveJob = (j) => j.status === 'queued' || j.status === 'downloading';

export function keepLog(job, old) {
  if (!old || job.log !== undefined || old.log === undefined) return job;
  return { ...job, log: old.log, command_args: old.command_args };
}

export function mergeList(prev, list) {
  if (!Array.isArray(list)) return prev;
  const byId = new Map(prev.map((j) => [j.id, j]));
  return list.map((job) => keepLog(job, byId.get(job.id)));
}

export function pruneFinished(list, limit = RECENT_FINISHED_LIMIT) {
  let finished = 0;
  const kept = list.filter((j) => isActiveJob(j) || ++finished <= limit);
  return kept.length === list.length ? list : kept;
}

export function applyUpdate(prev, job) {
  const index = prev.findIndex((j) => j.id === job.id);
  if (index === -1) return pruneFinished([job, ...prev]);
  const next = prev.slice();
  next[index] = keepLog({ ...prev[index], ...job }, prev[index]);
  return pruneFinished(next);
}

export function byQueueOrder(a, b) {
  const byPriority = (b.priority || 0) - (a.priority || 0);
  if (byPriority) return byPriority;
  const ta = a.created_at || '';
  const tb = b.created_at || '';
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}

export function countStatuses(jobs) {
  const counts = { queued: 0, downloading: 0, completed: 0, failed: 0 };
  for (const j of jobs) counts[j.status] = (counts[j.status] || 0) + 1;
  return counts;
}
