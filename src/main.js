/**
 * LyricDisplay NDI™ Companion – main process
 *
 * Headless Electron application with two modes from the same executable:
 *
 *  Coordinator (default)
 *   1. Listens for TCP commands from the main LyricDisplay app.
 *   2. Starts one render worker process per enabled output and aggregates
 *      their telemetry.
 *
 *  Render worker (`--render-worker`)
 *   1. Loads one output page served by the main app's backend in an
 *      offscreen BrowserWindow.
 *   2. Captures rendered frames via Chromium's offscreen paint event.
 *   3. Pushes straight-alpha BGRA (or BGRX when opaque) frames to NDI using
 *      the `grandi` native module, paced by the NDI clock.
 *
 * NDI® is a registered trademark of Vizrt NDI AB. https://ndi.video
 */

import { app } from 'electron';
import fs from 'fs';
import { parseArgs } from './cli.js';
import {
  configureCompanionUserData,
  getDefaultCompanionUserDataDir,
  resolveCompanionUserDataDir,
} from './userData.js';

// Software offscreen rendering delivers paint frames faster than GPU
// readback for this workload (measured), and keeps WebGL/video decoding off
// the operator's GPU. Each render worker has its own software compositor.
app.disableHardwareAcceleration();

// With software rendering the GPU service only hosts the compositor. Running
// it in-process saves one process (about 40 MB) per instance; in A/B runs of
// three concurrent heavy workers it rendered at least as fast as a separate
// GPU process. Each render worker still has its own compositor.
app.commandLine.appendSwitch('in-process-gpu');

// Prevent the default Electron window from appearing.
app.on('window-all-closed', (e) => e.preventDefault?.());

const args = parseArgs(process.argv);
const requestedUserDataDir = resolveCompanionUserDataDir(
  args.userDataDir,
  process.env,
  getDefaultCompanionUserDataDir(app.getPath('appData'))
);
let userDataConfigurationError = null;

try {
  configureCompanionUserData({ app, fs, userDataDir: requestedUserDataDir });
} catch (error) {
  userDataConfigurationError = error;
  console.error('[Companion] Could not configure the managed user-data directory:', error.message);
}

const startRenderWorker = async () => {
  if (!args.outputKey || !args.outputConfig || !args.channelPort) {
    console.error('[Companion] Render worker launched without an output configuration');
    app.exit(2);
    return;
  }
  const { runRenderWorker } = await import('./renderWorker.js');
  runRenderWorker({
    outputKey: args.outputKey,
    outputConfig: args.outputConfig,
    appUrl: args.appUrl,
    hashRouting: args.hashRouting,
    channelPort: args.channelPort,
    workerId: args.workerId,
  });
};

let shutdownPromise = null;
let coordinatorShutdown = null;

const startCoordinator = async () => {
  const [{ startIpcServer, stopIpcServer }, { initOutputManager, destroyOutputManager }, { destroyNdiBackend }, { initSettings }] = await Promise.all([
    import('./ipc.js'),
    import('./outputManager.js'),
    import('./ndiSender.js'),
    import('./settings.js'),
  ]);

  console.log('=============================================');
  console.log('  LyricDisplay NDI Companion v' + app.getVersion());
  console.log('=============================================');
  console.log(`  IPC : tcp://${args.host}:${args.port}`);
  console.log(`  App : ${args.appUrl}`);
  if (requestedUserDataDir) console.log(`  Data: ${requestedUserDataDir}`);
  console.log('');

  initSettings();
  initOutputManager(args.appUrl, { hashRouting: args.hashRouting });
  startIpcServer(args.host, args.port, { authToken: args.authToken });

  coordinatorShutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    console.log('[Companion] Shutting down…');
    stopIpcServer();
    shutdownPromise = Promise.resolve(destroyOutputManager()).finally(() => {
      destroyNdiBackend();
      app.quit();
    });
    return shutdownPromise;
  };
};

if (userDataConfigurationError) {
  app.whenReady().then(() => app.exit(1));
} else if (args.renderWorker) {
  app.whenReady().then(startRenderWorker);
} else {
  app.whenReady().then(startCoordinator);
  const shutdown = () => (coordinatorShutdown ? coordinatorShutdown() : app.quit());
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
