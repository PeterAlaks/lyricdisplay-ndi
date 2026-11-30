/**
 * Output telemetry: cadence statistics, health warnings, and the aggregated
 * payload returned to the main app's `request_stats` command.
 *
 * Render cadence is measured from paint events. Offscreen pages only paint
 * when their content changes, so `render_fps` reports how fast the page is
 * actually producing new frames while it animates. Send cadence is measured
 * from completed NDI sends, which continue (as repeats) while content is
 * static.
 */

export const FRAME_SAMPLE_CAPACITY = 120;
export const WORKER_STATS_STALE_MS = 5000;
const FRAMES_STALE_MS = 5000;
const SEND_CADENCE_MIN_RATIO = 0.9;
const RENDER_CADENCE_MIN_RATIO = 0.75;

export function getIdleThresholdMs(framerate) {
  return Math.max(1000, (1000 / Math.max(1, framerate)) * 4);
}

export function computeIntervalStats(samples, targetFps) {
  const count = samples.length;
  if (count === 0) {
    return { count: 0, fps: 0, avgMs: 0, p95Ms: 0, jitterMs: 0 };
  }

  const avgMs = samples.reduce((total, sample) => total + sample, 0) / count;
  const sorted = [...samples].sort((a, b) => a - b);
  const p95Ms = sorted[Math.min(Math.floor(count * 0.95), count - 1)];
  const targetMs = 1000 / Math.max(1, targetFps);
  const jitterMs = samples.reduce((total, sample) => total + Math.abs(sample - targetMs), 0) / count;

  return {
    count,
    fps: avgMs > 0 ? 1000 / avgMs : 0,
    avgMs,
    p95Ms,
    jitterMs,
  };
}

/**
 * Ring buffer of intervals between consecutive marks. A gap longer than
 * `idleResetMs` is an intentional pause (static content), not slow rendering,
 * so it clears the window instead of being recorded.
 */
export function createIntervalTracker({ capacity = FRAME_SAMPLE_CAPACITY, idleResetMs = Infinity } = {}) {
  const buffer = new Array(capacity).fill(0);
  let index = 0;
  let size = 0;
  let previous = null;

  const reset = () => {
    index = 0;
    size = 0;
    previous = null;
  };

  return {
    mark(timestampMs) {
      if (previous !== null) {
        const delta = timestampMs - previous;
        if (delta > idleResetMs) {
          index = 0;
          size = 0;
        } else if (delta >= 0) {
          buffer[index] = delta;
          index = (index + 1) % capacity;
          size = Math.min(size + 1, capacity);
        }
      }
      previous = timestampMs;
    },
    reset,
    samples() {
      const start = size < capacity ? 0 : index;
      const result = [];
      for (let i = 0; i < size; i += 1) {
        result.push(buffer[(start + i) % capacity]);
      }
      return result;
    },
  };
}

export function evaluateOutputWarnings(key, output, { now = Date.now() } = {}) {
  const flags = [];
  if (!output) return flags;

  const framerate = Math.max(1, Number(output.framerate) || 30);
  const isActivelyPainting = output.lastPaintTs > 0 && now - output.lastPaintTs <= getIdleThresholdMs(framerate);

  if (!output.senderReady) flags.push(`${key}:sender_not_ready`);
  if (!output.pageLoaded) flags.push(`${key}:page_not_loaded`);
  if (output.senderReady && output.lastSendTs > 0 && now - output.lastSendTs > FRAMES_STALE_MS) {
    flags.push(`${key}:frames_stale`);
  }
  if (output.actualWidth > 0 && (output.actualWidth !== output.width || output.actualHeight !== output.height)) {
    flags.push(`${key}:render_size_mismatch`);
  }

  const sendWarmupSamples = Math.min(framerate * 3, FRAME_SAMPLE_CAPACITY);
  if ((output.send_samples || 0) >= sendWarmupSamples && output.send_fps < framerate * SEND_CADENCE_MIN_RATIO) {
    flags.push(`${key}:send_cadence_low`);
  }

  const renderWarmupSamples = Math.min(framerate * 2, FRAME_SAMPLE_CAPACITY);
  if (
    isActivelyPainting
    && (output.render_samples || 0) >= renderWarmupSamples
    && output.render_fps < framerate * RENDER_CADENCE_MIN_RATIO
  ) {
    flags.push(`${key}:render_cadence_low`);
  }

  return flags;
}

function placeholderSnapshot(key) {
  return {
    enabled: true,
    sourceName: `LyricDisplay ${key}`,
    width: 0,
    height: 0,
    framerate: 0,
    framesSent: 0,
    framesDropped: 0,
    framesRepeated: 0,
    framesCoalesced: 0,
    ndiSendFailures: 0,
    lastPaintTs: 0,
    lastSendTs: 0,
    actualWidth: 0,
    actualHeight: 0,
    senderReady: false,
    connections: 0,
    tally: { onProgram: false, onPreview: false },
    pageLoaded: false,
    loadError: null,
    render_fps: 0,
    render_samples: 0,
    avg_frame_ms: 0,
    p95_frame_ms: 0,
    send_fps: 0,
    send_samples: 0,
    avg_send_ms: 0,
    p95_send_ms: 0,
    avg_send_jitter_ms: 0,
    paintCount: 0,
    sendCount: 0,
  };
}

/**
 * @param {{ key: string, snapshot: object|null, process: { state: string, restarts: number, statsAt: number, pid: number|null } }[]} entries
 */
export function aggregateOutputStats(entries, { backendState = {}, now = Date.now() } = {}) {
  const perOutput = {};
  const warningFlags = [];
  if (backendState.available === false) {
    warningFlags.push('ndi_backend_unavailable');
  }

  const totals = {
    sent: 0,
    dropped: 0,
    repeated: 0,
    coalesced: 0,
    failures: 0,
    connections: 0,
    program: 0,
    preview: 0,
    paintCount: 0,
    sendCount: 0,
    weightedAvgFrameMs: 0,
    weightedRenderFps: 0,
    weightedSendFps: 0,
    weightedAvgSendMs: 0,
    weightedJitterMs: 0,
    maxP95FrameMs: 0,
    maxP95SendMs: 0,
  };

  for (const { key, snapshot, process: processInfo = {} } of entries) {
    const output = snapshot || placeholderSnapshot(key);
    const state = processInfo.state || 'running';
    const statsAgeMs = processInfo.statsAt > 0 ? now - processInfo.statsAt : null;

    if (state !== 'running') {
      warningFlags.push(`${key}:worker_${state}`);
    } else if (!snapshot) {
      warningFlags.push(`${key}:worker_starting`);
    } else if (statsAgeMs !== null && statsAgeMs > WORKER_STATS_STALE_MS) {
      warningFlags.push(`${key}:worker_unresponsive`);
    }
    if (snapshot) {
      warningFlags.push(...evaluateOutputWarnings(key, snapshot, { now }));
    }

    totals.sent += output.framesSent || 0;
    totals.dropped += output.framesDropped || 0;
    totals.repeated += output.framesRepeated || 0;
    totals.coalesced += output.framesCoalesced || 0;
    totals.failures += output.ndiSendFailures || 0;
    totals.connections += output.connections || 0;
    if (output.tally?.onProgram) totals.program += 1;
    if (output.tally?.onPreview) totals.preview += 1;
    totals.paintCount += output.paintCount || 0;
    totals.sendCount += output.sendCount || 0;
    totals.weightedAvgFrameMs += (output.avg_frame_ms || 0) * (output.paintCount || 0);
    totals.weightedRenderFps += (output.render_fps || 0) * (output.paintCount || 0);
    totals.weightedSendFps += (output.send_fps || 0) * (output.sendCount || 0);
    totals.weightedAvgSendMs += (output.avg_send_ms || 0) * (output.sendCount || 0);
    totals.weightedJitterMs += (output.avg_send_jitter_ms || 0) * (output.sendCount || 0);
    totals.maxP95FrameMs = Math.max(totals.maxP95FrameMs, output.p95_frame_ms || 0);
    totals.maxP95SendMs = Math.max(totals.maxP95SendMs, output.p95_send_ms || 0);

    perOutput[key] = {
      ...output,
      process: {
        pid: processInfo.pid ?? null,
        state,
        restarts: processInfo.restarts || 0,
        statsAgeMs,
      },
    };
  }

  const byPaint = (value) => (totals.paintCount > 0 ? value / totals.paintCount : 0);
  const bySend = (value) => (totals.sendCount > 0 ? value / totals.sendCount : 0);

  return {
    render_fps: byPaint(totals.weightedRenderFps),
    send_fps: bySend(totals.weightedSendFps),
    sent_frames: totals.sent,
    dropped_frames: totals.dropped,
    repeated_frames: totals.repeated,
    coalesced_frames: totals.coalesced,
    ndi_send_failures: totals.failures,
    connected_receivers: totals.connections,
    program_tally_sources: totals.program,
    preview_tally_sources: totals.preview,
    avg_frame_ms: byPaint(totals.weightedAvgFrameMs),
    p95_frame_ms: totals.maxP95FrameMs,
    avg_send_ms: bySend(totals.weightedAvgSendMs),
    p95_send_ms: totals.maxP95SendMs,
    avg_send_jitter_ms: bySend(totals.weightedJitterMs),
    perOutput,
    outputs: perOutput,
    health: {
      ndi_backend: backendState.backend || 'unavailable',
      ndi_initialized: Boolean(backendState.initialized),
      ndi_sdk_version: backendState.sdkVersion || null,
      warning_flags: warningFlags,
      backend_error: backendState.error || null,
    },
  };
}
