/**
 * Output Manager (coordinator)
 *
 * Supervises one render worker process per enabled NDI output. Each worker is
 * a separate Electron instance (same executable, `--render-worker`) with its
 * own GPU process, so heavy outputs render in parallel instead of sharing one
 * software compositor thread. A worker that crashes is restarted without
 * touching the other outputs.
 */

import { app } from 'electron';
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import net from 'net';
import path from 'path';
import {
  buildOutputUrl,
  buildRenderWorkerArgs,
  outputConfigsDiffer,
  resolveOutputConfig,
} from './cli.js';
import {
  WORKER_TOKEN_ENV,
  authTokensMatch,
  createLineSplitter,
  encodeWorkerMessage,
  parseWorkerLine,
} from './ipcProtocol.js';
import { getNdiBackendState } from './ndiSender.js';
import { aggregateOutputStats } from './outputStats.js';
import { COMPANION_USER_DATA_ENV } from './userData.js';

const WORKER_SHUTDOWN_TIMEOUT_MS = 3000;
const WORKER_RESTART_WINDOW_MS = 60_000;
const MAX_WORKER_RESTARTS = 3;
const WORKER_RESTART_DELAY_MS = 1000;
const CADENCE_LOG_INTERVAL_MS = 60_000;
const PERMANENT_FATAL_REASONS = new Set(['invalid_output', 'ndi_backend_unavailable']);

/**
 * @typedef {Object} WorkerHandle
 * @property {string} key
 * @property {{ width: number, height: number, framerate: number, sourceName: string }} config
 * @property {import('child_process').ChildProcess|null} child
 * @property {import('net').Socket|null} socket  channel to the connected worker
 * @property {string} workerId  identifies the current launch on the channel
 * @property {'starting'|'running'|'restarting'|'failed'} state
 * @property {object|null} snapshot  latest stats reported by the worker
 * @property {number} statsAt
 * @property {number[]} restartTimes
 * @property {number} restartCount
 * @property {boolean} stopping
 * @property {NodeJS.Timeout|null} restartTimer
 * @property {object|null} fatal
 */

/** @type {Map<string, WorkerHandle>} */
const outputs = new Map();
const outputOperations = new Map();
let baseAppUrl = 'http://127.0.0.1:4000';
let useHashRouting = true;
let lastCadenceLogTs = 0;

/**
 * Initialise the output manager.
 * @param {string} appUrl   Base URL of the main LyricDisplay backend
 * @param {object} [opts]
 * @param {boolean} [opts.hashRouting=true]  Use hash-based routing when requested by the host app
 */
export function initOutputManager(appUrl, opts = {}) {
  baseAppUrl = appUrl || baseAppUrl;
  useHashRouting = opts.hashRouting !== false;
}

export function destroyOutputManager() {
  return Promise.all([...outputs.keys()].map((key) => disableOutput(key))).finally(closeWorkerChannel);
}

// ============ Worker channel ============
// Workers connect back to this loopback listener; the coordinator uses it to
// receive stats and to request shutdown. If the coordinator dies, the socket
// closes and every worker shuts itself down.

let workerChannel = null;

function ensureWorkerChannel() {
  if (workerChannel) return workerChannel.ready;

  const channel = {
    token: randomBytes(24).toString('hex'),
    port: 0,
    server: net.createServer((socket) => acceptWorkerSocket(socket, channel)),
    ready: null,
  };
  channel.ready = new Promise((resolve, reject) => {
    channel.server.once('error', (error) => {
      if (workerChannel === channel) workerChannel = null;
      reject(error);
    });
    channel.server.listen(0, '127.0.0.1', () => {
      channel.port = channel.server.address().port;
      resolve(channel);
    });
  });
  workerChannel = channel;
  return channel.ready;
}

function closeWorkerChannel() {
  const channel = workerChannel;
  workerChannel = null;
  if (!channel) return;
  try { channel.server.close(); } catch { /* ignore */ }
}

function acceptWorkerSocket(socket, channel) {
  let bound = null;
  socket.setNoDelay(true);
  socket.setEncoding('utf8');
  const helloTimer = setTimeout(() => { if (!bound) socket.destroy(); }, 5000);

  socket.on('data', createLineSplitter((line) => {
    const message = parseWorkerLine(line);
    if (!message) return;

    if (!bound) {
      if (message.type !== 'hello' || !authTokensMatch(message.token, channel.token)) {
        socket.destroy();
        return;
      }
      const handle = outputs.get(message.outputKey);
      if (!handle || handle.stopping || handle.workerId !== message.workerId) {
        // A worker from a superseded launch: tell it to leave.
        socket.end(encodeWorkerMessage({ type: 'shutdown' }));
        return;
      }
      clearTimeout(helloTimer);
      bound = handle;
      handle.socket = socket;
      return;
    }

    handleWorkerMessage(bound, message);
  }, { onOverflow: () => socket.destroy() }));

  socket.on('error', () => { /* worker exited */ });
  socket.on('close', () => {
    clearTimeout(helloTimer);
    if (bound?.socket === socket) bound.socket = null;
  });
}

function queueOutputOperation(outputKey, operation) {
  const key = String(outputKey || '');
  const previous = outputOperations.get(key) || Promise.resolve();
  const next = previous.catch(() => null).then(operation);
  const tracked = next.finally(() => {
    if (outputOperations.get(key) === tracked) {
      outputOperations.delete(key);
    }
  });
  outputOperations.set(key, tracked);
  return next;
}

function getWorkerUserDataDir(outputKey) {
  return path.join(app.getPath('userData'), 'Workers', outputKey);
}

function forwardLog(stream, write) {
  stream.setEncoding('utf8');
  stream.on('data', createLineSplitter(write, { maxBufferBytes: 64 * 1024 }));
}

function handleWorkerMessage(handle, message) {
  if (message.type === 'stats') {
    handle.snapshot = message.payload || null;
    handle.statsAt = Date.now();
    handle.state = 'running';
  } else if (message.type === 'fatal') {
    handle.fatal = message.payload || { reason: 'unknown' };
    console.error(`[OutputManager] ${handle.key} worker reported a fatal error:`, JSON.stringify(handle.fatal));
  }
}

async function spawnWorker(handle) {
  const channel = await ensureWorkerChannel();
  if (handle.stopping || outputs.get(handle.key) !== handle) return;

  const userDataDir = getWorkerUserDataDir(handle.key);
  handle.workerId = randomBytes(8).toString('hex');
  const args = buildRenderWorkerArgs({
    outputKey: handle.key,
    outputConfig: handle.config,
    appUrl: baseAppUrl,
    hashRouting: useHashRouting,
    userDataDir,
    channelPort: channel.port,
    workerId: handle.workerId,
    appPath: app.isPackaged ? '' : app.getAppPath(),
  });
  const env = {
    ...process.env,
    [COMPANION_USER_DATA_ENV]: userDataDir,
    [WORKER_TOKEN_ENV]: channel.token,
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: path.dirname(process.execPath),
    env,
    windowsHide: true,
  });
  handle.child = child;
  handle.socket = null;
  handle.snapshot = null;
  handle.statsAt = 0;
  handle.fatal = null;
  handle.state = handle.restartCount > 0 ? 'restarting' : 'starting';

  forwardLog(child.stdout, (line) => console.log(`[worker:${handle.key}] ${line}`));
  forwardLog(child.stderr, (line) => console.error(`[worker:${handle.key}] ${line}`));

  child.on('error', (error) => {
    console.error(`[OutputManager] Could not start ${handle.key} worker:`, error.message);
  });
  child.on('exit', (code, signal) => {
    if (handle.child === child) handle.child = null;
    if (handle.stopping || outputs.get(handle.key) !== handle) return;
    console.error(`[OutputManager] ${handle.key} worker exited unexpectedly (code ${code ?? 'none'}${signal ? `, ${signal}` : ''})`);
    scheduleWorkerRestart(handle);
  });

  console.log(`[OutputManager] Started ${handle.key} worker (pid ${child.pid}) @ ${handle.config.width}x${handle.config.height} ${handle.config.framerate}fps → "${handle.config.sourceName}"`);
}

function scheduleWorkerRestart(handle) {
  if (handle.fatal && PERMANENT_FATAL_REASONS.has(handle.fatal.reason)) {
    handle.state = 'failed';
    return;
  }

  const now = Date.now();
  handle.restartTimes = handle.restartTimes.filter((ts) => now - ts < WORKER_RESTART_WINDOW_MS);
  if (handle.restartTimes.length >= MAX_WORKER_RESTARTS) {
    handle.state = 'failed';
    console.error(`[OutputManager] ${handle.key} worker restart limit reached`);
    return;
  }

  handle.restartTimes.push(now);
  handle.restartCount += 1;
  handle.state = 'restarting';
  handle.snapshot = null;
  handle.restartTimer = setTimeout(() => {
    handle.restartTimer = null;
    if (handle.stopping || outputs.get(handle.key) !== handle) return;
    spawnWorker(handle).catch((error) => {
      console.error(`[OutputManager] Could not restart ${handle.key} worker:`, error.message);
      handle.state = 'failed';
    });
  }, WORKER_RESTART_DELAY_MS);
}

function stopWorker(handle) {
  handle.stopping = true;
  if (handle.restartTimer) {
    clearTimeout(handle.restartTimer);
    handle.restartTimer = null;
  }

  const child = handle.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      console.warn(`[OutputManager] ${handle.key} worker did not exit in ${WORKER_SHUTDOWN_TIMEOUT_MS}ms; terminating`);
      try { child.kill(); } catch { /* already gone */ }
      resolve();
    }, WORKER_SHUTDOWN_TIMEOUT_MS);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });

    // A worker that has connected shuts down gracefully (NDI sender destroyed,
    // source withdrawn). One still starting up has nothing to flush.
    const socket = handle.socket;
    if (socket && !socket.destroyed) {
      socket.end(encodeWorkerMessage({ type: 'shutdown' }));
    } else {
      try { child.kill(); } catch { /* already gone */ }
    }
  });
}

async function applyOutputConfig(outputKey, config) {
  if (!buildOutputUrl(baseAppUrl, outputKey, useHashRouting)) {
    console.warn(`[OutputManager] Unknown output key: ${outputKey}`);
    return false;
  }

  const backendState = getNdiBackendState();
  if (!backendState.available) {
    console.warn(`[OutputManager] Cannot enable ${outputKey}: NDI backend unavailable${backendState.error ? ` (${backendState.error})` : ''}`);
    return false;
  }

  const existing = outputs.get(outputKey);
  if (existing && existing.state !== 'failed' && !outputConfigsDiffer(existing.config, config)) {
    return true;
  }
  if (existing) {
    await disableOutputNow(outputKey);
  }

  /** @type {WorkerHandle} */
  const handle = {
    key: outputKey,
    config,
    child: null,
    socket: null,
    workerId: '',
    state: 'starting',
    snapshot: null,
    statsAt: 0,
    restartTimes: [],
    restartCount: 0,
    stopping: false,
    restartTimer: null,
    fatal: null,
  };
  outputs.set(outputKey, handle);
  try {
    await spawnWorker(handle);
  } catch (error) {
    console.error(`[OutputManager] Could not start ${outputKey} worker:`, error.message);
    outputs.delete(outputKey);
    return false;
  }
  return true;
}

export function enableOutput(outputKey, config = {}) {
  return queueOutputOperation(outputKey, () => applyOutputConfig(outputKey, resolveOutputConfig(outputKey, config)));
}

export function disableOutput(outputKey) {
  return queueOutputOperation(outputKey, () => disableOutputNow(outputKey));
}

async function disableOutputNow(outputKey) {
  const handle = outputs.get(outputKey);
  if (!handle) return false;

  console.log(`[OutputManager] Disabling ${outputKey}`);
  outputs.delete(outputKey);
  await stopWorker(handle);
  return true;
}

export function updateOutputConfig(outputKey, config) {
  return queueOutputOperation(outputKey, () => {
    const handle = outputs.get(outputKey);
    if (!handle) return false;
    return applyOutputConfig(outputKey, resolveOutputConfig(outputKey, config, handle.config));
  });
}

/**
 * Aggregated stats across all outputs, in the format expected by the main
 * app's telemetry grid and production-readiness check.
 */
export function getOutputStats() {
  const now = Date.now();
  const entries = [...outputs.values()].map((handle) => ({
    key: handle.key,
    snapshot: handle.snapshot,
    process: {
      pid: handle.child?.pid ?? null,
      state: handle.state,
      restarts: handle.restartCount,
      statsAt: handle.statsAt,
    },
  }));
  const stats = aggregateOutputStats(entries, { backendState: getNdiBackendState(), now });

  if (outputs.size > 0 && now - lastCadenceLogTs >= CADENCE_LOG_INTERVAL_MS) {
    lastCadenceLogTs = now;
    console.log('[OutputManager] Cadence', JSON.stringify({
      warnings: stats.health.warning_flags,
      outputs: Object.fromEntries(Object.entries(stats.perOutput).map(([key, output]) => [key, {
        target: `${output.width}x${output.height}@${output.framerate}`,
        actual: output.actualWidth > 0 ? `${output.actualWidth}x${output.actualHeight}` : 'pending',
        renderFps: Number((output.render_fps || 0).toFixed(1)),
        sendFps: Number((output.send_fps || 0).toFixed(1)),
        repeated: output.framesRepeated,
        coalesced: output.framesCoalesced,
        format: output.pixelFormat || 'BGRA',
        worker: output.process,
      }])),
    }));
  }

  return stats;
}

export function isOutputEnabled(outputKey) {
  return outputs.has(outputKey);
}
