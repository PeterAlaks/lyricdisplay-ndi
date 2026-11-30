/**
 * Frame pipeline between Chromium's offscreen paint events and an NDI sender.
 *
 * - The latest-frame pump decouples rendering from sending. Paint events only
 *   replace a single-frame mailbox; the pump sends whatever is newest, paced by
 *   the NDI sender's video clock, and re-sends the previous frame when nothing
 *   new was painted. Receivers therefore get a steady cadence (including late
 *   joiners while a slide is static) without forcing Chromium to repaint
 *   unchanged content.
 * - Chromium paints premultiplied BGRA, while NDI documents BGRA/RGBA frames
 *   as straight (not premultiplied) alpha. Converting once per new frame keeps
 *   anti-aliased text edges and translucent colours from looking darker in
 *   receivers.
 */

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** UNPREMULTIPLY_LUT[(alpha << 8) | channel] = round(channel * 255 / alpha), clamped. */
const UNPREMULTIPLY_LUT = (() => {
  const lut = new Uint8Array(256 * 256);
  for (let alpha = 1; alpha < 256; alpha += 1) {
    const row = alpha << 8;
    for (let channel = 0; channel < 256; channel += 1) {
      lut[row | channel] = Math.min(255, Math.round((channel * 255) / alpha));
    }
  }
  return lut;
})();

/**
 * Convert a premultiplied BGRA buffer to straight alpha in place.
 * Fully transparent and fully opaque pixels are untouched, which keeps the
 * common lyric-overlay case (mostly transparent) cheap.
 *
 * @param {Buffer|Uint8Array} buffer
 * @returns {{ opaque: boolean }} whether every pixel had alpha 255
 */
export function unpremultiplyBgraInPlace(buffer) {
  const byteLength = buffer.length - (buffer.length % 4);
  let opaque = true;

  if (IS_LITTLE_ENDIAN && buffer.byteOffset % 4 === 0) {
    const pixels = new Uint32Array(buffer.buffer, buffer.byteOffset, byteLength / 4);
    for (let i = 0; i < pixels.length; i += 1) {
      const value = pixels[i];
      const alpha = value >>> 24;
      if (alpha === 255) continue;
      opaque = false;
      if (alpha === 0) continue;
      const row = alpha << 8;
      pixels[i] = (value & 0xff000000)
        | (UNPREMULTIPLY_LUT[row | ((value >>> 16) & 0xff)] << 16)
        | (UNPREMULTIPLY_LUT[row | ((value >>> 8) & 0xff)] << 8)
        | UNPREMULTIPLY_LUT[row | (value & 0xff)];
    }
    return { opaque };
  }

  for (let i = 0; i < byteLength; i += 4) {
    const alpha = buffer[i + 3];
    if (alpha === 255) continue;
    opaque = false;
    if (alpha === 0) continue;
    const row = alpha << 8;
    buffer[i] = UNPREMULTIPLY_LUT[row | buffer[i]];
    buffer[i + 1] = UNPREMULTIPLY_LUT[row | buffer[i + 1]];
    buffer[i + 2] = UNPREMULTIPLY_LUT[row | buffer[i + 2]];
  }
  return { opaque };
}

/**
 * Choose BGRA or BGRX per send. BGRX tells NDI the frame has no alpha, so it
 * can skip alpha encoding for opaque outputs (for example full-screen video
 * backgrounds). Switching to BGRX waits for a sustained opaque run so a fade
 * does not flip the stream format back and forth; any transparency returns to
 * BGRA on the very next frame.
 */
export function createPixelFormatSelector({ opaqueSendsBeforeOpaqueFormat = 30 } = {}) {
  const threshold = Math.max(1, Math.floor(opaqueSendsBeforeOpaqueFormat));
  let streak = 0;

  return {
    next(opaque) {
      if (!opaque) {
        streak = 0;
        return 'BGRA';
      }
      streak = Math.min(streak + 1, threshold);
      return streak >= threshold ? 'BGRX' : 'BGRA';
    },
    reset() {
      streak = 0;
    },
  };
}

const defaultWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} options
 * @param {(prepared: any, info: { repeated: boolean, revision: number }) => Promise<void>} options.send
 * @param {(frame: any) => any} [options.prepare] Called once per new frame before its first send.
 * @param {(details: object) => void} [options.onSendComplete]
 * @param {(error: Error) => void} [options.onSendFailure]
 * @param {number} [options.minIntervalMs] Floor between sends when the sender returns early.
 * @param {number} [options.failureBackoffMs] Delay before retrying after a failed send.
 */
export function createLatestFramePump({
  send,
  prepare = (frame) => frame,
  onSendComplete = () => {},
  onSendFailure = () => {},
  minIntervalMs = 0,
  failureBackoffMs = 100,
  now = () => performance.now(),
  wait = defaultWait,
} = {}) {
  if (typeof send !== 'function') {
    throw new TypeError('createLatestFramePump requires a send function');
  }

  let running = false;
  let loopActive = false;
  let inFlight = false;
  let latestFrame = null;
  let latestRevision = 0;
  let preparedFrame = null;
  let preparedRevision = 0;
  let lastSentRevision = 0;
  let idleWaiters = [];

  const settleIdleWaiters = () => {
    if (inFlight || loopActive) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    waiters.forEach((resolve) => resolve());
  };

  const run = async () => {
    if (loopActive) return;
    loopActive = true;
    try {
      while (running && latestFrame) {
        const revision = latestRevision;
        const repeated = revision === lastSentRevision;
        const coalesced = repeated ? 0 : Math.max(0, revision - lastSentRevision - 1);
        const startedAt = now();
        let failed = false;

        inFlight = true;
        try {
          if (revision !== preparedRevision) {
            preparedFrame = prepare(latestFrame);
            preparedRevision = revision;
          }
          await send(preparedFrame, { repeated, revision });
          onSendComplete({
            repeated,
            coalesced,
            revision,
            durationMs: Math.max(0, now() - startedAt),
          });
        } catch (error) {
          failed = true;
          onSendFailure(error);
        } finally {
          lastSentRevision = revision;
          inFlight = false;
        }

        if (!running) break;
        const minimumGapMs = failed ? failureBackoffMs : minIntervalMs;
        const elapsedMs = now() - startedAt;
        if (elapsedMs < minimumGapMs) {
          await wait(minimumGapMs - elapsedMs);
        }
      }
    } finally {
      loopActive = false;
      settleIdleWaiters();
    }
  };

  return {
    push(frame) {
      if (!frame) return false;
      latestFrame = frame;
      latestRevision += 1;
      if (running) run();
      return true;
    },

    start() {
      if (running) return;
      running = true;
      run();
    },

    /** Stop sending. Resolves once any in-flight send has settled. */
    stop() {
      running = false;
      latestFrame = null;
      preparedFrame = null;
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        settleIdleWaiters();
      });
    },

    getState() {
      return {
        running,
        inFlight,
        hasFrame: Boolean(latestFrame),
        latestRevision,
        lastSentRevision,
      };
    },
  };
}
