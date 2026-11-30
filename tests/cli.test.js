import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildOutputUrl, buildRenderWorkerArgs, parseArgs, resolveOutputConfig } from '../src/cli.js';
import {
  COMPANION_USER_DATA_ENV,
  configureCompanionUserData,
  getDefaultCompanionUserDataDir,
  resolveCompanionUserDataDir,
} from '../src/userData.js';

test('accepts a custom LyricDisplay backend URL', () => {
  assert.equal(
    parseArgs(['companion', '--app-url', 'http://127.0.0.1:4567']).appUrl,
    'http://127.0.0.1:4567'
  );
});

test('parses managed user-data paths in both Electron argument forms', () => {
  assert.equal(parseArgs(['electron', '.', '--user-data-dir', 'C:/managed/data']).userDataDir, 'C:/managed/data');
  assert.equal(parseArgs(['companion', '--user-data-dir=C:/managed/data']).userDataDir, 'C:/managed/data');
});

test('uses the managed environment path when Electron omits its command-line switch', () => {
  const requestedPath = path.join(os.tmpdir(), 'lyricdisplay-managed-ndi-data');
  assert.equal(
    resolveCompanionUserDataDir('', { [COMPANION_USER_DATA_ENV]: requestedPath }),
    path.resolve(requestedPath)
  );
});

test('defaults standalone launches to the main LyricDisplay NDI user-data directory', () => {
  const appDataPath = path.join(os.tmpdir(), 'lyricdisplay-app-data');
  const managedPath = getDefaultCompanionUserDataDir(appDataPath);

  assert.equal(managedPath, path.join(appDataPath, 'LyricDisplay', 'NDI', 'User Data'));
  assert.equal(resolveCompanionUserDataDir('', {}, managedPath), path.resolve(managedPath));
});

test('configures both persistent and Chromium session data before startup', () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricdisplay-ndi-user-data-'));
  const configuredPaths = new Map();
  const app = { setPath: (name, value) => configuredPaths.set(name, value) };

  try {
    assert.equal(configureCompanionUserData({ app, fs, userDataDir }), userDataDir);
    assert.equal(configuredPaths.get('userData'), userDataDir);
    assert.equal(configuredPaths.get('sessionData'), userDataDir);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('render workers receive their output configuration through a round-trippable CLI', () => {
  const args = buildRenderWorkerArgs({
    outputKey: 'output2',
    outputConfig: { width: 1280, height: 720, framerate: 50, sourceName: 'Main "Lyrics" — Hall' },
    appUrl: 'http://127.0.0.1:4567',
    hashRouting: false,
    userDataDir: 'C:/managed/data/Workers/output2',
    channelPort: 51234,
    workerId: 'w-7f3a',
  });

  // Electron exits (code 127) before running any JS when a URL positional is
  // followed by another positional, so every worker argument must be a single
  // `--switch` token.
  assert.ok(args.every((arg) => arg.startsWith('--')), `positional worker argument in ${JSON.stringify(args)}`);

  const parsed = parseArgs(['companion', ...args]);
  assert.equal(parsed.renderWorker, true);
  assert.equal(parsed.outputKey, 'output2');
  assert.deepEqual(parsed.outputConfig, { width: 1280, height: 720, framerate: 50, sourceName: 'Main "Lyrics" — Hall' });
  assert.equal(parsed.appUrl, 'http://127.0.0.1:4567');
  assert.equal(parsed.hashRouting, false);
  assert.equal(parsed.userDataDir, 'C:/managed/data/Workers/output2');
  assert.equal(parsed.channelPort, 51234);
  assert.equal(parsed.workerId, 'w-7f3a');
});

test('coordinator launches ignore malformed worker configuration', () => {
  const parsed = parseArgs(['companion', '--output-config', '%%%not-base64-json%%%']);
  assert.equal(parsed.renderWorker, false);
  assert.equal(parsed.outputConfig, null);
});

test('output configuration resolves presets, custom sizes, and previous values', () => {
  assert.deepEqual(resolveOutputConfig('output1', { resolution: '720p', framerate: 60, sourceName: 'A' }), {
    width: 1280, height: 720, framerate: 60, sourceName: 'A',
  });
  assert.deepEqual(resolveOutputConfig('stage', { resolution: 'custom', customWidth: 1024, customHeight: 768 }), {
    width: 1024, height: 768, framerate: 30, sourceName: 'LyricDisplay stage',
  });
  assert.deepEqual(
    resolveOutputConfig('output1', { resolution: 'custom' }, { width: 800, height: 600, framerate: 25, sourceName: 'Prev' }),
    { width: 800, height: 600, framerate: 25, sourceName: 'Prev' }
  );
});

test('output URLs follow the requested routing mode', () => {
  assert.equal(buildOutputUrl('http://127.0.0.1:4000', 'output1', true), 'http://127.0.0.1:4000/#/output1');
  assert.equal(buildOutputUrl('http://127.0.0.1:4000', 'output7', false), 'http://127.0.0.1:4000/output7');
  assert.equal(buildOutputUrl('http://127.0.0.1:4000', 'stage', false), 'http://127.0.0.1:4000/stage');
  assert.equal(buildOutputUrl('http://127.0.0.1:4000', '../admin', false), null);
});
