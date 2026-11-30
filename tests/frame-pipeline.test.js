import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLatestFramePump,
  createPixelFormatSelector,
  unpremultiplyBgraInPlace,
} from '../src/framePipeline.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function createControlledPump(options = {}) {
  const sends = [];
  const completions = [];
  const failures = [];
  const waits = [];
  const pump = createLatestFramePump({
    send: (frame, info) => {
      const pending = deferred();
      sends.push({ frame, info, pending });
      return pending.promise;
    },
    onSendComplete: (details) => completions.push(details),
    onSendFailure: (error) => failures.push(error),
    wait: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    ...options,
  });
  return { pump, sends, completions, failures, waits };
}

test('pump sends the newest frame and counts frames replaced while a send was in flight', async () => {
  const { pump, sends, completions } = createControlledPump();

  pump.push({ id: 1 });
  pump.start();
  await flush();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].frame.id, 1);

  pump.push({ id: 2 });
  pump.push({ id: 3 });
  sends[0].pending.resolve();
  await flush();

  assert.equal(sends.length, 2);
  assert.equal(sends[1].frame.id, 3);
  assert.equal(sends[1].info.repeated, false);
  assert.equal(completions[0].coalesced, 0);

  sends[1].pending.resolve();
  await flush();
  assert.equal(completions[1].coalesced, 1, 'frame 2 was rendered but never reached NDI');
  pump.stop();
});

test('pump keeps re-sending the latest frame so receivers see static content', async () => {
  let prepareCalls = 0;
  const { pump, sends, completions } = createControlledPump({
    prepare: (frame) => {
      prepareCalls += 1;
      return { ...frame, prepared: true };
    },
  });

  pump.push({ id: 1 });
  pump.start();
  await flush();
  sends[0].pending.resolve();
  await flush();
  sends[1].pending.resolve();
  await flush();

  assert.equal(sends.length, 3);
  assert.deepEqual(sends.map((entry) => entry.frame.id), [1, 1, 1]);
  assert.deepEqual(sends.map((entry) => entry.info.repeated), [false, true, true]);
  assert.equal(sends[2].frame.prepared, true);
  assert.equal(prepareCalls, 1, 'a repeated frame is prepared only once');
  assert.deepEqual(completions.map((entry) => entry.repeated), [false, true]);
  pump.stop();
});

test('pump waits for start and stops only after the in-flight send settles', async () => {
  const { pump, sends } = createControlledPump();

  pump.push({ id: 1 });
  await flush();
  assert.equal(sends.length, 0);

  pump.start();
  await flush();
  assert.equal(sends.length, 1);

  let stopped = false;
  pump.stop().then(() => { stopped = true; });
  await flush();
  assert.equal(stopped, false);

  sends[0].pending.resolve();
  await flush();
  assert.equal(stopped, true);
  assert.equal(sends.length, 1);
  assert.equal(pump.getState().hasFrame, false);
});

test('pump reports failed sends and backs off before retrying', async () => {
  const { pump, sends, failures, waits } = createControlledPump({ failureBackoffMs: 120 });

  pump.push({ id: 1 });
  pump.start();
  await flush();
  sends[0].pending.reject(new Error('sender gone'));
  await flush();

  assert.equal(failures.length, 1);
  assert.equal(failures[0].message, 'sender gone');
  assert.ok(waits.some((ms) => ms > 0 && ms <= 120));
  assert.equal(sends.length, 2, 'the pump retries after backing off');
  pump.stop();
});

test('pump paces itself when the sender returns faster than the minimum interval', async () => {
  let clock = 0;
  const { pump, sends, waits } = createControlledPump({ minIntervalMs: 16, now: () => clock });

  pump.push({ id: 1 });
  pump.start();
  await flush();
  clock += 4;
  sends[0].pending.resolve();
  await flush();

  assert.ok(waits.includes(12));
  pump.stop();
});

test('unpremultiply restores straight alpha for translucent pixels', () => {
  const pixels = Buffer.from([
    128, 128, 128, 128, // 50% white as Chromium paints it
    153, 0, 0, 153, // 60% blue
    0, 0, 0, 0, // transparent
    10, 20, 30, 255, // opaque
  ]);

  const result = unpremultiplyBgraInPlace(pixels);

  assert.deepEqual([...pixels], [
    255, 255, 255, 128,
    255, 0, 0, 153,
    0, 0, 0, 0,
    10, 20, 30, 255,
  ]);
  assert.equal(result.opaque, false);
});

test('unpremultiply reports fully opaque frames and handles unaligned buffers', () => {
  const backing = Buffer.alloc(4 * 3 + 1);
  const pixels = backing.subarray(1);
  pixels.set([1, 2, 3, 255, 4, 5, 6, 255, 64, 32, 16, 128]);

  assert.equal(unpremultiplyBgraInPlace(pixels.subarray(0, 8)).opaque, true);
  assert.equal(unpremultiplyBgraInPlace(pixels).opaque, false);
  assert.deepEqual([...pixels.subarray(8)], [128, 64, 32, 128]);
});

test('pixel format switches to BGRX only after a sustained run of opaque frames', () => {
  const selector = createPixelFormatSelector({ opaqueSendsBeforeOpaqueFormat: 3 });

  assert.equal(selector.next(true), 'BGRA');
  assert.equal(selector.next(true), 'BGRA');
  assert.equal(selector.next(true), 'BGRX');
  assert.equal(selector.next(true), 'BGRX');
  assert.equal(selector.next(false), 'BGRA', 'transparency returns to BGRA immediately');
  assert.equal(selector.next(true), 'BGRA');
});
