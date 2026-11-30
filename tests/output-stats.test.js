import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateOutputStats,
  computeIntervalStats,
  createIntervalTracker,
  evaluateOutputWarnings,
} from '../src/outputStats.js';

const NOW = 1_000_000;

function snapshot(overrides = {}) {
  return {
    enabled: true,
    sourceName: 'LyricDisplay Output 1',
    width: 1920,
    height: 1080,
    framerate: 30,
    framesSent: 300,
    framesDropped: 0,
    framesRepeated: 0,
    framesCoalesced: 0,
    ndiSendFailures: 0,
    lastPaintTs: NOW - 100,
    lastSendTs: NOW - 30,
    actualWidth: 1920,
    actualHeight: 1080,
    senderReady: true,
    connections: 1,
    tally: { onProgram: false, onPreview: false },
    pageLoaded: true,
    loadError: null,
    render_fps: 30,
    render_samples: 120,
    avg_frame_ms: 33.3,
    p95_frame_ms: 36,
    send_fps: 30,
    send_samples: 120,
    avg_send_ms: 33.3,
    p95_send_ms: 36,
    avg_send_jitter_ms: 1,
    paintCount: 300,
    sendCount: 300,
    ...overrides,
  };
}

test('interval statistics report cadence, p95, and jitter against the target rate', () => {
  const stats = computeIntervalStats([33, 34, 33, 33, 50], 30);

  assert.equal(stats.count, 5);
  assert.equal(Math.round(stats.fps), 27);
  assert.equal(stats.p95Ms, 50);
  assert.ok(stats.jitterMs > 3);
  assert.deepEqual(computeIntervalStats([], 30), { count: 0, fps: 0, avgMs: 0, p95Ms: 0, jitterMs: 0 });
});

test('interval tracker drops an intentional idle gap instead of averaging it in', () => {
  const tracker = createIntervalTracker({ capacity: 4, idleResetMs: 1000 });
  [0, 33, 66, 99].forEach((ts) => tracker.mark(ts));
  assert.deepEqual(tracker.samples(), [33, 33, 33]);

  tracker.mark(5000);
  assert.deepEqual(tracker.samples(), []);
  tracker.mark(5040);
  [5080, 5120, 5160, 5200].forEach((ts) => tracker.mark(ts));
  assert.deepEqual(tracker.samples(), [40, 40, 40, 40], 'the ring buffer keeps the newest samples');
});

test('static content is healthy while frames keep being sent', () => {
  const flags = evaluateOutputWarnings('output1', snapshot({
    lastPaintTs: NOW - 60_000,
    lastSendTs: NOW - 30,
    render_fps: 0,
    render_samples: 0,
  }), { now: NOW });

  assert.deepEqual(flags, []);
});

test('render cadence warning fires only while content is actively animating below target', () => {
  const struggling = snapshot({ render_fps: 21, render_samples: 90 });
  assert.ok(evaluateOutputWarnings('output1', struggling, { now: NOW }).includes('output1:render_cadence_low'));

  const idle = snapshot({ render_fps: 21, render_samples: 90, lastPaintTs: NOW - 5000 });
  assert.equal(evaluateOutputWarnings('output1', idle, { now: NOW }).includes('output1:render_cadence_low'), false);

  const video25 = snapshot({ render_fps: 25, render_samples: 90 });
  assert.equal(evaluateOutputWarnings('output1', video25, { now: NOW }).includes('output1:render_cadence_low'), false);
});

test('send and readiness warnings describe the failing stage', () => {
  const flags = evaluateOutputWarnings('stage', snapshot({
    senderReady: false,
    pageLoaded: false,
    lastSendTs: NOW - 6000,
    send_fps: 20,
    actualWidth: 1280,
  }), { now: NOW });

  assert.ok(flags.includes('stage:sender_not_ready'));
  assert.ok(flags.includes('stage:page_not_loaded'));
  assert.ok(flags.includes('stage:send_cadence_low'));
  assert.ok(flags.includes('stage:render_size_mismatch'));

  const stalled = evaluateOutputWarnings('stage', snapshot({ lastSendTs: NOW - 6000 }), { now: NOW });
  assert.ok(stalled.includes('stage:frames_stale'));
});

test('aggregation keeps the legacy telemetry contract and surfaces worker health', () => {
  const stats = aggregateOutputStats([
    { key: 'output1', snapshot: snapshot({ framesRepeated: 40, framesCoalesced: 2 }), process: { state: 'running', restarts: 0, statsAt: NOW - 500, pid: 11 } },
    { key: 'output2', snapshot: snapshot({ render_fps: 20, render_samples: 120, paintCount: 100 }), process: { state: 'running', restarts: 1, statsAt: NOW - 500, pid: 12 } },
    { key: 'stage', snapshot: null, process: { state: 'restarting', restarts: 2, statsAt: 0, pid: null } },
    { key: 'output3', snapshot: snapshot(), process: { state: 'running', restarts: 0, statsAt: NOW - 9000, pid: 14 } },
  ], {
    now: NOW,
    backendState: { available: true, backend: 'grandi', initialized: true, sdkVersion: 'NDI 6', error: null },
  });

  assert.equal(stats.repeated_frames, 40);
  assert.equal(stats.coalesced_frames, 2);
  assert.equal(stats.sent_frames, 900);
  assert.equal(stats.connected_receivers, 3);
  assert.equal(Math.round(stats.render_fps), 29, 'render fps is weighted by paint count');
  assert.equal(stats.perOutput, stats.outputs);
  assert.equal(stats.perOutput.output2.process.restarts, 1);
  assert.equal(stats.perOutput.stage.senderReady, false);
  assert.equal(stats.health.ndi_backend, 'grandi');
  assert.ok(stats.health.warning_flags.includes('output2:render_cadence_low'));
  assert.ok(stats.health.warning_flags.includes('stage:worker_restarting'));
  assert.ok(stats.health.warning_flags.includes('output3:worker_unresponsive'));
});
