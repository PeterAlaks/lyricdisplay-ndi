import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WORKER_MESSAGE_PREFIX,
  authTokensMatch,
  createLineSplitter,
  encodeWorkerMessage,
  isValidIpcMessage,
  parseWorkerLine,
} from '../src/ipcProtocol.js';

test('IPC authentication compares exact tokens', () => {
  assert.equal(authTokensMatch('secret', 'secret'), true);
  assert.equal(authTokensMatch('secret2', 'secret'), false);
  assert.equal(authTokensMatch(null, 'secret'), false);
  assert.equal(authTokensMatch(undefined, ''), true);
});

test('IPC message validation requires a bounded command type', () => {
  assert.equal(isValidIpcMessage({ type: 'hello' }), true);
  assert.equal(isValidIpcMessage({}), false);
  assert.equal(isValidIpcMessage([]), false);
  assert.equal(isValidIpcMessage({ type: 'x'.repeat(65) }), false);
});

test('worker messages round-trip over stdout lines and ignore ordinary log output', () => {
  const line = encodeWorkerMessage({ type: 'stats', payload: { framesSent: 3 } });
  assert.equal(line.endsWith('\n'), true);
  assert.deepEqual(parseWorkerLine(line.trim()), { type: 'stats', payload: { framesSent: 3 } });
  assert.equal(parseWorkerLine('[OutputManager] Enabling output1'), null);
  assert.equal(parseWorkerLine(`${WORKER_MESSAGE_PREFIX}{not json`), null);
  assert.equal(parseWorkerLine(`${WORKER_MESSAGE_PREFIX}{"payload":1}`), null);
});

test('line splitter reassembles chunked lines and drops oversized input', () => {
  const lines = [];
  const overflows = [];
  const feed = createLineSplitter((line) => lines.push(line), {
    maxBufferBytes: 16,
    onOverflow: () => overflows.push(true),
  });

  feed('alpha\r\nbe');
  feed('ta\n\ngam');
  feed('ma\n');
  assert.deepEqual(lines, ['alpha', 'beta', 'gamma']);

  feed('x'.repeat(20));
  assert.equal(overflows.length, 1);
  feed('delta\n');
  assert.deepEqual(lines, ['alpha', 'beta', 'gamma', 'delta']);
});
