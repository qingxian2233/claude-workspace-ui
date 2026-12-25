// An error whose message is safe to show in the page and to store in a task: it is always one of our own
// sentences, never text from the network, the NAS or a library.
export class NasError extends Error {
  constructor(status, code, message, { retryable = false } = {}) { super(message); this.status = status; this.code = code; this.retryable = retryable; }
}
export const fail = (status, code, message, options) => new NasError(status, code, message, options);
// Anything unexpected is reduced to its code before it reaches a log line.
export const errorCode = error => (/^[A-Za-z0-9_]{1,60}$/.test(String(error?.code || '')) ? String(error.code) : error?.name === 'Error' ? 'ERROR' : String(error?.name || 'ERROR').replace(/\W/g, '').slice(0, 40));
