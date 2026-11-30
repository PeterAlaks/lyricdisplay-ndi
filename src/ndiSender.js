/**
 * NDI Sender – wraps the `grandi` native module.
 *
 * Each sender represents one NDI source on the network.
 * Frames are submitted as raw BGRA buffers from the offscreen paint event.
 */

import {
  createLatestFramePump,
  createPixelFormatSelector,
  unpremultiplyBgraInPlace,
} from './framePipeline.js';

let grandi = null;
let loadError = null;
let backendInitialized = false;
let sdkVersion = null;

function describeError(error) {
  if (!error) return null;

  const messages = [];
  const visited = new Set();
  const visit = (candidate) => {
    if (!candidate || visited.has(candidate)) return;
    visited.add(candidate);

    if (candidate.message && !messages.includes(candidate.message)) {
      messages.push(candidate.message);
    }
    if (Array.isArray(candidate.errors)) {
      candidate.errors.forEach(visit);
    }
    visit(candidate.cause);
  };

  visit(error);
  return messages.join(' | ') || String(error);
}

try {
  const mod = await import('grandi');
  const candidate = mod.default || mod;
  if (typeof candidate.initialize !== 'function' || !candidate.initialize()) {
    throw new Error('The NDI runtime could not initialize on this CPU');
  }

  grandi = candidate;
  backendInitialized = true;
  sdkVersion = typeof grandi.version === 'function' ? grandi.version() : null;
  console.log(`[NdiSender] Grandi initialized${sdkVersion ? ` (${sdkVersion})` : ''}`);
} catch (err) {
  loadError = err;
  console.error('[NdiSender] Failed to load or initialize grandi:', err);
  console.error('[NdiSender] NDI output will be unavailable.');
}

/**
 * @typedef {Object} NdiSenderHandle
 * @property {object} sender       – grandi Sender instance
 * @property {string} name
 * @property {number} width
 * @property {number} height
 * @property {number} framerate
 * @property {boolean} ready       – true once the async sender is created
 * @property {boolean} sending     – true while a video() call is in flight
 * @property {'BGRA'|'BGRX'} pixelFormat – format of the most recent send
 * @property {Function} sendFrame
 * @property {Function} destroy
 */

/**
 * Create an NDI sender for a given source name and resolution.
 *
 * Painted frames go into a latest-frame pump: the sender's video clock paces
 * sends, the newest frame always wins, and the last frame is repeated while
 * content is static. Frames are converted from Chromium's premultiplied alpha
 * to NDI's straight alpha once, before their first send.
 *
 * @param {string} name      NDI source name visible on the network
 * @param {number} width     Frame width in pixels
 * @param {number} height    Frame height in pixels
 * @param {number} framerate Target framerate (used for NDI timing metadata)
 * @returns {NdiSenderHandle|null}
 */
export function createNdiSender(name, width, height, framerate, callbacks = {}) {
  if (!grandi) {
    console.warn(`[NdiSender] grandi not available – "${name}" will not broadcast.`);
    return null;
  }

  const FOURCC = {
    BGRA: grandi.FourCC?.BGRA,
    BGRX: grandi.FourCC?.BGRX,
  };
  const FORMAT_PROGRESSIVE = grandi.FrameType?.Progressive;

  if (FOURCC.BGRA == null || FORMAT_PROGRESSIVE == null) {
    console.error('[NdiSender] Could not resolve Grandi v2 video enums – NDI output unavailable.');
    return null;
  }

  const frameIntervalMs = 1000 / Math.max(1, framerate);
  const formatSelector = createPixelFormatSelector({
    opaqueSendsBeforeOpaqueFormat: Math.max(1, Math.round(framerate)),
  });
  let pump = null;

  /** @type {NdiSenderHandle} */
  const handle = {
    sender: null,
    creating: true,
    createPromise: null,
    name,
    width,
    height,
    framerate,
    ready: false,
    sending: false,
    inflight: 0,
    closing: false,
    closed: false,
    destroyPromise: null,
    pixelFormat: 'BGRA',

    /**
     * Offer a newly painted BGRA frame. The buffer must not be reused by the
     * caller; it is converted in place and may be re-sent several times.
     *
     * @param {Buffer} bgraBuffer  Premultiplied pixel data (width * height * 4 bytes)
     * @param {number} w           Actual frame width
     * @param {number} h           Actual frame height
     * @returns {boolean} whether the frame was accepted into the pump
     */
    sendFrame(bgraBuffer, w, h) {
      if (handle.closing || handle.closed) return false;
      return pump.push({ data: bgraBuffer, width: w, height: h });
    },

    destroy() {
      if (handle.closed) return;
      handle.closing = true;
      pump.stop();
      if (handle.sender) {
        try {
          console.log(`[NdiSender] Destroying sender "${name}"`);
          handle.sender.destroy();
        } catch { /* ignore */ }
        handle.sender = null;
        handle.ready = false;
      }
      handle.closed = true;
    },

    destroyGracefully({ timeoutMs = 1500, label = name } = {}) {
      if (handle.closed) return Promise.resolve({ forced: false });
      if (handle.destroyPromise) return handle.destroyPromise;

      handle.closing = true;
      const settled = Promise.all([pump.stop(), handle.createPromise]).then(() => false);
      const timedOut = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(true), timeoutMs);
        timer.unref?.();
      });

      handle.destroyPromise = Promise.race([settled, timedOut]).then((forced) => {
        if (forced) {
          console.warn(`[NdiSender] Graceful destroy timeout for "${label}" after ${timeoutMs}ms`);
        }
        handle.destroy();
        return { forced };
      });
      return handle.destroyPromise;
    },

    getRuntimeState() {
      if (!handle.ready || !handle.sender || handle.closing) {
        return {
          connections: 0,
          sourceName: name,
          tally: { onProgram: false, onPreview: false },
        };
      }

      try {
        const tally = handle.sender.tally();
        return {
          connections: handle.sender.connections(),
          sourceName: handle.sender.sourceName(),
          tally: {
            onProgram: Boolean(tally?.onProgram),
            onPreview: Boolean(tally?.onPreview),
          },
        };
      } catch (err) {
        console.warn(`[NdiSender] Could not read sender state for "${name}":`, err.message);
        return {
          connections: 0,
          sourceName: name,
          tally: { onProgram: false, onPreview: false },
        };
      }
    },
  };

  pump = createLatestFramePump({
    prepare: (frame) => ({ ...frame, ...unpremultiplyBgraInPlace(frame.data) }),
    send: async (frame) => {
      if (!handle.ready || !handle.sender || handle.closing) {
        throw new Error('NDI sender is not ready');
      }

      const pixelFormat = FOURCC.BGRX != null ? formatSelector.next(frame.opaque) : 'BGRA';
      handle.pixelFormat = pixelFormat;
      handle.sending = true;
      handle.inflight += 1;
      try {
        await handle.sender.video({
          type: 'video',
          xres: frame.width,
          yres: frame.height,
          frameRateN: framerate,
          frameRateD: 1,
          pictureAspectRatio: frame.width / frame.height,
          fourCC: FOURCC[pixelFormat],
          frameFormatType: FORMAT_PROGRESSIVE,
          lineStrideBytes: frame.width * 4,
          data: frame.data,
          timecode: grandi.TIMECODE_SYNTHESIZE,
        });
      } finally {
        handle.sending = false;
        handle.inflight = Math.max(0, handle.inflight - 1);
      }
    },
    onSendComplete: (details) => callbacks.onSendComplete?.(details),
    onSendFailure: (err) => callbacks.onSendFailure?.(err),
    // The NDI clock normally paces sends; this floor only prevents a hot loop
    // if a send ever returns early.
    minIntervalMs: frameIntervalMs * 0.5,
    failureBackoffMs: Math.max(100, frameIntervalMs),
  });

  handle.createPromise = grandi.send({ name, clockVideo: true, clockAudio: false })
    .then((sender) => {
      if (handle.closing || handle.closed) {
        sender.destroy();
        return;
      }
      handle.sender = sender;
      handle.ready = true;
      pump.start();
      const srcName = sender.sourceName();
      console.log(`[NdiSender] Sender ready: "${srcName}" (${width}x${height} @ ${framerate}fps)`);
    })
    .catch((err) => {
      console.error(`[NdiSender] Failed to create sender "${name}":`, err.message);
    })
    .finally(() => {
      handle.creating = false;
    });

  return handle;
}

export function getNdiBackendState() {
  return {
    available: Boolean(grandi),
    backend: grandi ? 'grandi' : 'unavailable',
    initialized: backendInitialized,
    sdkVersion,
    error: describeError(loadError),
  };
}

export function destroyNdiBackend() {
  if (!grandi || !backendInitialized) return false;

  try {
    return grandi.destroy() !== false;
  } catch (err) {
    console.error('[NdiSender] Failed to shut down Grandi:', err);
    return false;
  } finally {
    backendInitialized = false;
    grandi = null;
  }
}

/**
 * Destroy an NDI sender handle.
 * @param {NdiSenderHandle|null} handle
 */
export function destroyNdiSender(handle, options = {}) {
  if (!handle) return;
  if (typeof handle.destroyGracefully === 'function') {
    return handle.destroyGracefully(options);
  }
  handle.destroy();
  return Promise.resolve({ forced: false });
}
