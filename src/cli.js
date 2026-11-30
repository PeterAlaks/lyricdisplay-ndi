/**
 * Launch configuration for the NDI companion.
 *
 * The companion runs in two modes from the same executable:
 *  - coordinator (default): IPC server for the main app; supervises workers.
 *  - render worker (`--render-worker`): renders and sends exactly one output.
 *    Each worker is its own Electron instance with its own GPU process, so
 *    outputs no longer share a single software compositor thread.
 */

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 9137;
const DEFAULT_APP_URL = 'http://127.0.0.1:4000';

export const RESOLUTION_MAP = {
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
  '4k': { width: 3840, height: 2160 },
};

const OUTPUT_PATHS = {
  output1: 'output1',
  output2: 'output2',
  stage: 'stage',
};

export function parseArgs(argv) {
  const args = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    appUrl: DEFAULT_APP_URL,
    hashRouting: true,
    authToken: '',
    userDataDir: '',
    renderWorker: false,
    outputKey: '',
    outputConfig: null,
    channelPort: 0,
    workerId: '',
  };

  for (let i = 0; i < argv.length; i++) {
    const token = String(argv[i]);
    if (token === '--no-hash') {
      args.hashRouting = false;
      continue;
    }
    if (token === '--render-worker') {
      args.renderWorker = true;
      continue;
    }

    // Accept both `--switch value` and `--switch=value`.
    const equals = token.indexOf('=');
    const name = token.startsWith('--') && equals > 2 ? token.slice(0, equals) : token;
    let value;
    if (name !== token) {
      value = token.slice(equals + 1);
    } else if (VALUE_SWITCHES.has(token) && argv[i + 1]) {
      value = argv[++i];
    } else {
      continue;
    }

    switch (name) {
      case '--host': args.host = value; break;
      case '--port': {
        const p = Number(value);
        if (Number.isFinite(p) && p >= 1024 && p <= 65535) args.port = p;
        break;
      }
      case '--auth-token': args.authToken = value; break;
      case '--app-url': args.appUrl = value; break;
      case '--user-data-dir': args.userDataDir = value; break;
      case '--output': args.outputKey = value; break;
      case '--output-config': args.outputConfig = decodeOutputConfig(value); break;
      case '--worker-channel': {
        const p = Number(value);
        if (Number.isInteger(p) && p > 0 && p <= 65535) args.channelPort = p;
        break;
      }
      case '--worker-id': args.workerId = value; break;
      default: break;
    }
  }

  return args;
}

const VALUE_SWITCHES = new Set([
  '--host',
  '--port',
  '--auth-token',
  '--app-url',
  '--user-data-dir',
  '--output',
  '--output-config',
  '--worker-channel',
  '--worker-id',
]);

function encodeOutputConfig(config) {
  return Buffer.from(JSON.stringify(config), 'utf8').toString('base64url');
}

function decodeOutputConfig(value) {
  try {
    const decoded = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    return decoded && typeof decoded === 'object' && !Array.isArray(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Arguments the coordinator passes to a render worker. `appPath` is only set
 * in development, where the worker runs the companion source through the
 * Electron binary (mirroring how the main app launches the companion).
 *
 * Every value is attached with `=`: Electron exits with code 127 before any
 * JavaScript runs when a URL positional is followed by another positional
 * (for example `--app-url http://host:port --worker-channel 9`).
 */
export function buildRenderWorkerArgs({
  outputKey,
  outputConfig,
  appUrl,
  hashRouting,
  userDataDir,
  channelPort,
  workerId,
  appPath = '',
}) {
  return [
    `--user-data-dir=${userDataDir}`,
    ...(appPath ? [appPath] : []),
    '--render-worker',
    `--output=${outputKey}`,
    `--output-config=${encodeOutputConfig(outputConfig)}`,
    `--app-url=${appUrl}`,
    `--worker-channel=${channelPort}`,
    `--worker-id=${workerId}`,
    ...(hashRouting ? [] : ['--no-hash']),
  ];
}

/**
 * Resolve the main app's stored output settings into concrete render
 * dimensions, falling back to an existing output's values when updating.
 */
export function resolveOutputConfig(outputKey, config = {}, previous = null) {
  const safeConfig = config && typeof config === 'object' ? config : {};
  const resolution = safeConfig.resolution || '1080p';
  const custom = {
    width: Number(safeConfig.customWidth) || previous?.width || 1920,
    height: Number(safeConfig.customHeight) || previous?.height || 1080,
  };
  const { width, height } = RESOLUTION_MAP[resolution] || custom;

  return {
    width,
    height,
    framerate: Number(safeConfig.framerate) || previous?.framerate || 30,
    sourceName: safeConfig.sourceName || previous?.sourceName || `LyricDisplay ${outputKey}`,
  };
}

export function outputConfigsDiffer(a, b) {
  return !a || !b
    || a.width !== b.width
    || a.height !== b.height
    || a.framerate !== b.framerate
    || a.sourceName !== b.sourceName;
}

export function buildOutputUrl(baseAppUrl, outputKey, hashRouting) {
  const routePath = OUTPUT_PATHS[outputKey] || (/^output\d+$/i.test(String(outputKey)) ? outputKey : null);
  if (!routePath) return null;
  return hashRouting ? `${baseAppUrl}/#/${routePath}` : `${baseAppUrl}/${routePath}`;
}
