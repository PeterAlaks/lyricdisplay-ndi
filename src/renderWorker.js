/**
 * Render worker
 *
 * Runs in its own companion process (launched with `--render-worker`) and
 * owns exactly one output: an offscreen BrowserWindow that loads the output
 * page, plus the NDI sender fed from its paint events. Giving every output a
 * separate Electron instance gives it a separate GPU process, so outputs no
 * longer queue behind one software compositor thread.
 *
 * Talks to the coordinator over a loopback socket using prefixed JSON lines:
 * it sends `stats` once per second and exits on `shutdown` or when the socket
 * closes (the coordinator went away), so a worker is never orphaned.
 */

import { app, BrowserWindow } from 'electron';
import net from 'net';
import { buildOutputUrl } from './cli.js';
import {
  WORKER_TOKEN_ENV,
  createLineSplitter,
  encodeWorkerMessage,
  parseWorkerLine,
} from './ipcProtocol.js';
import {
  createNdiSender,
  destroyNdiBackend,
  destroyNdiSender,
  getNdiBackendState,
} from './ndiSender.js';
import {
  computeIntervalStats,
  createIntervalTracker,
  getIdleThresholdMs,
} from './outputStats.js';

const STATS_INTERVAL_MS = 1000;
const LOAD_RETRY_DELAYS_MS = [1000, 2000, 5000, 10000];
const RENDERER_RELOAD_DELAY_MS = 1000;
const COORDINATOR_CONNECT_TIMEOUT_MS = 5000;
const ERR_ABORTED = -3;

export function runRenderWorker({ outputKey, outputConfig, appUrl, hashRouting, channelPort, workerId }) {
  let connected = false;
  let shutdownHandler = (reason) => {
    console.log(`[RenderWorker:${outputKey}] Exiting before start (${reason})`);
    app.exit(0);
  };

  const channel = net.createConnection({ host: '127.0.0.1', port: channelPort });
  const connectTimer = setTimeout(() => {
    if (!connected) {
      console.error(`[RenderWorker:${outputKey}] Could not reach the coordinator on port ${channelPort}`);
      app.exit(3);
    }
  }, COORDINATOR_CONNECT_TIMEOUT_MS);

  const emit = (message) => {
    if (!connected || channel.destroyed) return;
    try {
      channel.write(encodeWorkerMessage(message));
    } catch { /* coordinator gone; close handler shuts down */ }
  };

  channel.setEncoding('utf8');
  channel.on('data', createLineSplitter((line) => {
    if (parseWorkerLine(line)?.type === 'shutdown') shutdownHandler('requested');
  }));
  channel.on('error', () => { /* reported through close */ });
  channel.on('close', () => shutdownHandler('coordinator closed'));
  channel.on('connect', () => {
    connected = true;
    clearTimeout(connectTimer);
    channel.setNoDelay(true);
    emit({
      type: 'hello',
      token: process.env[WORKER_TOKEN_ENV] || '',
      outputKey,
      workerId,
      pid: process.pid,
    });
    shutdownHandler = startOutput({ outputKey, outputConfig, appUrl, hashRouting, emit, channel });
  });
}

function startOutput({ outputKey, outputConfig, appUrl, hashRouting, emit, channel }) {
  const failFast = (payload) => {
    channel.end(encodeWorkerMessage({ type: 'fatal', payload }), () => app.exit(2));
    setTimeout(() => app.exit(2), 1000);
    return () => {};
  };

  const width = Math.round(Number(outputConfig?.width));
  const height = Math.round(Number(outputConfig?.height));
  const framerate = Math.round(Number(outputConfig?.framerate)) || 30;
  const sourceName = String(outputConfig?.sourceName || `LyricDisplay ${outputKey}`);
  const url = buildOutputUrl(appUrl, outputKey, hashRouting);
  const backendState = getNdiBackendState();

  if (!url || !(width > 0) || !(height > 0)) {
    return failFast({ reason: 'invalid_output', outputKey });
  }
  if (!backendState.available) {
    return failFast({ reason: 'ndi_backend_unavailable', error: backendState.error });
  }

  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: {
      offscreen: {
        useSharedTexture: false,
        deviceScaleFactor: 1,
      },
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.setContentSize(width, height);
  win.webContents.setFrameRate(framerate);

  const state = {
    framesSent: 0,
    framesDropped: 0,
    framesRepeated: 0,
    framesCoalesced: 0,
    ndiSendFailures: 0,
    lastPaintTs: 0,
    lastSendTs: 0,
    actualWidth: 0,
    actualHeight: 0,
    paintCount: 0,
    sendCount: 0,
    pageLoaded: false,
    loadError: null,
    loadAttempts: 0,
    rendererRestarts: 0,
  };
  const paintIntervals = createIntervalTracker({ idleResetMs: getIdleThresholdMs(framerate) });
  const sendIntervals = createIntervalTracker({ idleResetMs: 2000 });
  let loadRetryTimer = null;
  let shuttingDown = false;

  const sender = createNdiSender(sourceName, width, height, framerate, {
    onSendFailure: (err) => {
      state.ndiSendFailures += 1;
      state.framesDropped += 1;
      if (state.ndiSendFailures <= 3) {
        console.error(`[RenderWorker:${outputKey}] NDI send error:`, err.message);
      }
    },
    onSendComplete: ({ repeated, coalesced }) => {
      sendIntervals.mark(performance.now());
      state.sendCount += 1;
      state.framesSent += 1;
      state.lastSendTs = Date.now();
      if (repeated) state.framesRepeated += 1;
      state.framesCoalesced += coalesced;
    },
  });

  const loadPage = () => {
    if (shuttingDown || win.isDestroyed()) return;
    state.loadAttempts += 1;
    win.loadURL(url).catch(() => { /* reported through did-fail-load */ });
  };

  const scheduleReload = (delayMs) => {
    if (shuttingDown || loadRetryTimer) return;
    loadRetryTimer = setTimeout(() => {
      loadRetryTimer = null;
      loadPage();
    }, delayMs);
  };

  win.webContents.on('dom-ready', () => {
    win.webContents.insertCSS(
      'html, body, #root { background: transparent !important; }'
    ).catch(() => { });
  });

  win.webContents.on('did-finish-load', () => {
    state.pageLoaded = true;
    state.loadError = null;
    state.loadAttempts = 0;
    // Guarantee a first frame even if the page settles before painting.
    win.webContents.invalidate();
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === ERR_ABORTED) return;
    state.pageLoaded = false;
    state.loadError = `${errorCode}: ${errorDescription}`;
    const delay = LOAD_RETRY_DELAYS_MS[Math.min(state.loadAttempts - 1, LOAD_RETRY_DELAYS_MS.length - 1)];
    console.error(`[RenderWorker:${outputKey}] Failed to load ${validatedURL}: ${state.loadError}; retrying in ${delay}ms`);
    scheduleReload(delay);
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    state.pageLoaded = false;
    state.loadError = `renderer ${details?.reason || 'gone'}`;
    state.rendererRestarts += 1;
    console.error(`[RenderWorker:${outputKey}] Page renderer ${details?.reason || 'gone'}; reloading`);
    scheduleReload(RENDERER_RELOAD_DELAY_MS);
  });

  win.webContents.on('paint', (_event, _dirty, image) => {
    const size = image.getSize();
    if (size.width === 0 || size.height === 0) return;

    paintIntervals.mark(performance.now());
    state.paintCount += 1;
    state.lastPaintTs = Date.now();
    state.actualWidth = size.width;
    state.actualHeight = size.height;

    if (!sender) return;
    try {
      sender.sendFrame(image.toBitmap(), size.width, size.height);
    } catch (err) {
      state.ndiSendFailures += 1;
      state.framesDropped += 1;
      if (state.ndiSendFailures <= 3) {
        console.error(`[RenderWorker:${outputKey}] Could not queue frame:`, err.message);
      }
    }
  });

  const snapshot = () => {
    const render = computeIntervalStats(paintIntervals.samples(), framerate);
    const send = computeIntervalStats(sendIntervals.samples(), framerate);
    const senderState = sender?.getRuntimeState?.() || {
      connections: 0,
      sourceName,
      tally: { onProgram: false, onPreview: false },
    };

    return {
      enabled: true,
      sourceName,
      width,
      height,
      framerate,
      framesSent: state.framesSent,
      framesDropped: state.framesDropped,
      framesRepeated: state.framesRepeated,
      framesCoalesced: state.framesCoalesced,
      ndiSendFailures: state.ndiSendFailures,
      lastPaintTs: state.lastPaintTs,
      lastSendTs: state.lastSendTs,
      actualWidth: state.actualWidth,
      actualHeight: state.actualHeight,
      senderReady: Boolean(sender?.ready),
      connections: senderState.connections,
      actualSourceName: senderState.sourceName,
      tally: senderState.tally,
      pageLoaded: state.pageLoaded,
      loadError: state.loadError,
      rendererRestarts: state.rendererRestarts,
      pixelFormat: sender?.pixelFormat || 'BGRA',
      alphaMode: 'straight',
      render_fps: render.fps,
      render_samples: render.count,
      avg_frame_ms: render.avgMs,
      p95_frame_ms: render.p95Ms,
      send_fps: send.fps,
      send_samples: send.count,
      avg_send_ms: send.avgMs,
      p95_send_ms: send.p95Ms,
      avg_send_jitter_ms: send.jitterMs,
      paintCount: state.paintCount,
      sendCount: state.sendCount,
    };
  };

  const statsTimer = setInterval(() => emit({ type: 'stats', payload: snapshot() }), STATS_INTERVAL_MS);

  const shutdown = async (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[RenderWorker:${outputKey}] Shutting down (${reason})`);
    clearInterval(statsTimer);
    if (loadRetryTimer) clearTimeout(loadRetryTimer);
    try {
      win.webContents.removeAllListeners('paint');
    } catch { /* already destroyed */ }

    try {
      await destroyNdiSender(sender, { timeoutMs: 1500, label: outputKey });
    } finally {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch { /* already destroyed */ }
      destroyNdiBackend();
      app.exit(0);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  console.log(`[RenderWorker:${outputKey}] ${url} @ ${width}x${height} ${framerate}fps → "${sourceName}" (pid ${process.pid})`);
  loadPage();
  return shutdown;
}
