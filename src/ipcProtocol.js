import { timingSafeEqual } from 'node:crypto';

export const IPC_PROTOCOL_VERSION = 2;
export const MAX_IPC_MESSAGE_BYTES = 256 * 1024;

export function isValidIpcMessage(message) {
  return Boolean(
    message
    && typeof message === 'object'
    && !Array.isArray(message)
    && typeof message.type === 'string'
    && message.type.length > 0
    && message.type.length <= 64
  );
}

export function authTokensMatch(receivedToken, requiredToken) {
  if (!requiredToken) return true;
  if (typeof receivedToken !== 'string') return false;

  const received = Buffer.from(receivedToken, 'utf8');
  const required = Buffer.from(requiredToken, 'utf8');
  return received.length === required.length && timingSafeEqual(received, required);
}

/**
 * Coordinator <-> render worker messages travel as prefixed JSON lines over a
 * loopback socket owned by the coordinator. (Electron's main-process stdin is
 * not a usable pipe on Windows, so stdio cannot carry coordinator commands.)
 * The prefix keeps the codec safe to use on streams shared with log output.
 */
export const WORKER_MESSAGE_PREFIX = '@@ldndi ';
export const WORKER_TOKEN_ENV = 'LYRICDISPLAY_NDI_WORKER_TOKEN';

/**
 * Split a utf8 text stream into lines, tolerating CRLF and chunk boundaries.
 * When the pending (unterminated) text exceeds `maxBufferBytes` it is
 * discarded and `onOverflow` is called.
 */
export function createLineSplitter(onLine, { maxBufferBytes = MAX_IPC_MESSAGE_BYTES, onOverflow = () => {} } = {}) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line.trim()) onLine(line);
      newline = buffer.indexOf('\n');
    }
    if (Buffer.byteLength(buffer, 'utf8') > maxBufferBytes) {
      buffer = '';
      onOverflow();
    }
  };
}

export function encodeWorkerMessage(message) {
  return `${WORKER_MESSAGE_PREFIX}${JSON.stringify(message)}\n`;
}

export function parseWorkerLine(line) {
  const text = String(line || '').trim();
  if (!text.startsWith(WORKER_MESSAGE_PREFIX)) return null;
  try {
    const message = JSON.parse(text.slice(WORKER_MESSAGE_PREFIX.length));
    return isValidIpcMessage(message) ? message : null;
  } catch {
    return null;
  }
}
