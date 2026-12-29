/**
 * Tells the interface when a universe uses format features this build doesn't
 * know: a newer Redstring wrote them. The reader keeps that data safe in
 * `_preserved` and the person should hear that an update would show it.
 *
 * importFromRedstring reports here; FormatNotice.jsx listens. Each distinct
 * set of unknown features is announced once per session, because the same
 * universe is read many times (opening, syncing, merging).
 */

const listeners = new Set();
const announced = new Set();
// Notices that came before anyone listened (a universe opened at start-up,
// before the interface mounted). The first listener gets them.
let waiting = [];

/**
 * @param {{ unknownFeatures: string[], minReaderVersion?: string|null }} notice
 * @returns {boolean} whether it was announced (false when already announced
 *   this session, or when there is nothing to say)
 */
export const reportFormatNotice = (notice) => {
  const ids = Array.isArray(notice?.unknownFeatures) ? [...notice.unknownFeatures].sort() : [];
  if (ids.length === 0) return false;
  const key = ids.join(',');
  if (announced.has(key)) return false;
  announced.add(key);
  const out = { ...notice, unknownFeatures: ids };
  if (listeners.size === 0) { waiting.push(out); return true; }
  for (const listener of listeners) deliver(listener, out);
  return true;
};

const deliver = (listener, notice) => {
  try { listener(notice); } catch { /* a listener's failure is its own */ }
};

/** Returns an unsubscribe function. */
export const onFormatNotice = (listener) => {
  listeners.add(listener);
  const queued = waiting;
  waiting = [];
  for (const notice of queued) deliver(listener, notice);
  return () => listeners.delete(listener);
};

/** Tests only: forget what was announced and queued. */
export const resetFormatNoticesForTests = () => {
  announced.clear();
  waiting = [];
};
