/**
 * Wait on one browser call for at most `ms`.
 *
 * The file lookups that run when a universe opens (IndexedDB, the File System
 * Access API) are each meant to answer in milliseconds. In practice one of
 * them sometimes never answers in a person's own browser, and the open then
 * waited on it with nothing on screen but "Loading". Each call goes through
 * here instead: one that doesn't answer in time is named in the console and
 * fails as NoAnswerError, so the caller can carry on as if access were
 * missing and the person gets the Allow access prompt. One that answers but
 * slowly is named too, so the next log says which call it was.
 */
export class NoAnswerError extends Error {
  constructor(what, ms) {
    super(`No answer from the browser for ${what} within ${ms}ms`);
    this.name = 'NoAnswerError';
    this.code = 'NO_ANSWER';
  }
}

const SLOW_MS = 1000;

export async function answerWithin(call, ms, what) {
  const started = Date.now();
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve(call),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new NoAnswerError(what, ms);
          console.warn(`[FileAccess] ${error.message}; carrying on without it`);
          reject(error);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    const took = Date.now() - started;
    if (took >= SLOW_MS && took < ms) {
      console.warn(`[FileAccess] ${what} took ${took}ms`);
    }
  }
}

export const isNoAnswer = (error) => error?.name === 'NoAnswerError';

// Handles whose permission check went unanswered, and when. The checks repeat
// through one open (folder, file, folder again), each time on a fresh handle
// read back from IndexedDB, so they're known by kind and name. After one has
// gone unanswered, waiting out the same silence again only adds to the open.
const unanswered = new Map();
const REMEMBER_MS = 60000;
const keyOf = (handle) => `${handle?.kind || 'handle'}:${handle?.name || ''}`;

/**
 * Whether the browser went without answering for this handle in the last
 * minute. Such a handle can't be asked either: a request on it waits forever
 * with no prompt shown, so the only way back is to pick it again.
 */
export const wasUnanswered = (handle) => {
  const at = unanswered.get(keyOf(handle));
  return !!at && Date.now() - at < REMEMBER_MS;
};

/** After a click asked for access, every handle gets asked properly again. */
export const forgetUnansweredPermissions = () => unanswered.clear();

/**
 * `handle.queryPermission`, waited on for at most `ms`. Unanswered, it counts
 * as 'prompt' (locked until a click), and the same handle answers 'prompt'
 * straight away for the next minute, or until a click asks for access.
 */
export async function queryPermissionWithin(handle, mode, ms, what) {
  const key = keyOf(handle);
  const at = unanswered.get(key);
  if (at && Date.now() - at < REMEMBER_MS) return 'prompt';
  try {
    const state = await answerWithin(handle.queryPermission({ mode }), ms, what);
    unanswered.delete(key);
    return state;
  } catch (error) {
    if (!isNoAnswer(error)) throw error;
    unanswered.set(key, Date.now());
    return 'prompt';
  }
}
