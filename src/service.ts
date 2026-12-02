// Illustrate：共有ドライブのEngineering以下のHTMLと、外付けHDDの制作data（`/data/pipeline/…`・`/data/shorts/…`・`/data/issues/…`の音声・動画・画像）を配信する、machineに1つの常駐service。
// 設定（人の値）はLocal Stateの`config/services/illustrate.json`、runtime・processの記録は`state/services/illustrate/`に置く。
// 外部公開のtunnel（ngrok）の設定は、設定の`tunnel`に持つ。

import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  assertProcessIdentity,
  defaultRunner,
  inspectProcess,
  type LocalState,
  type ProcessIdentity,
  readJsonFile,
  type Runner,
  withDirectoryLock,
  writeJsonAtomic,
} from '@sapilio/dev';
import {
  DATA_MOUNTS,
  type DataRoots,
  resolveServedFile,
  routeForServedFile,
} from './path-policy.ts';
import { hashFor } from './viewer-model.js';

const ILLUSTRATE_ID = 'sapilio.illustrate';
const ILLUSTRATE_HEALTH_SCHEMA = 3;
const ILLUSTRATE_CONFIG_SCHEMA = 3;
const DEFAULT_ILLUSTRATE_PORT = 41783;

const SOURCE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
/** runtime directoryへcopyするfile。互いだけをimportし、単独の`node runtime-server.ts`で動く。viewer.html・viewer-model.js・cockpit.html・cockpit-model.jsはブラウザへ返す */
const RUNTIME_FILES = [
  'runtime-server.ts',
  'path-policy.ts',
  'cockpit-folder.ts',
  'cockpit-assets.ts',
  'cockpit-model.js',
  'cockpit.html',
  'index-scan.ts',
  'scan-service.ts',
  'scan-worker.ts',
  'issue-titles.ts',
  'viewer.html',
  'viewer-model.js',
];

interface IllustratePaths {
  root: string;
  config: string;
  runtime: string;
  activeRuntime: string;
  process: string;
  log: string;
  serviceLock: string;
  /** 外部公開のngrokの記録・lock・log、起動のたびに書き直すTraffic Policy */
  tunnelRecord: string;
  tunnelLock: string;
  tunnelLog: string;
  trafficPolicy: string;
  /** 外付けHDDの制作dataの入口（Local Stateの`data/pipeline`・`data/shorts`・`data/issues`）。設定には持たず、起動のたびにLocal Stateから渡す */
  dataRoots: DataRoots;
}

export interface IllustrateConfig {
  schemaVersion: number;
  serviceId: string;
  host: string;
  urlHost: string;
  port: number;
  engineeringRoot: string;
  healthPath: string;
  /** 外部公開のtunnel。公開しないなら無い */
  tunnel?: { domain: string; trafficPolicy: unknown };
}

interface IllustrateHealth {
  schemaVersion?: number;
  serviceId?: string;
  sourceTreeSha?: string;
  pid?: number;
  host?: string;
  port?: number;
  engineeringRoot?: string;
  foreignHttpService?: boolean;
  responseStatus?: number;
}

interface ActiveRuntime {
  schemaVersion: number;
  sourceTreeSha: string;
  runtimeDirectory: string;
}

interface ProcessState {
  schemaVersion: number;
  sourceTreeSha: string;
  processIdentity: ProcessIdentity;
  port: number;
}

export function illustratePaths(localState: LocalState): IllustratePaths {
  const root = localState.serviceDirectory('illustrate');
  return {
    root,
    /** 設定は人の値なので、stateではなく`config/services/`にある */
    config: localState.serviceConfigFile('illustrate'),
    runtime: path.join(root, 'runtime'),
    activeRuntime: path.join(root, 'active-runtime.json'),
    process: path.join(root, 'process.json'),
    log: path.join(root, 'server.log'),
    serviceLock: path.join(root, '.service.lock'),
    tunnelRecord: path.join(root, 'ngrok.json'),
    tunnelLock: path.join(root, '.tunnel.lock'),
    tunnelLog: path.join(root, 'ngrok.log'),
    trafficPolicy: path.join(root, 'traffic-policy.json'),
    dataRoots: Object.fromEntries(
      DATA_MOUNTS.map((mount) => [mount, localState.dataDirectory(mount)]),
    ),
  };
}

/** 公開rootは共有ドライブの`Engineering`。issueは`Issues/SOL-N/`、projectは`Projects/P-SOL-N/`に置く */
function validateEngineeringRoot(engineeringRoot: string | undefined): string {
  if (!engineeringRoot || !path.isAbsolute(engineeringRoot)) {
    throw new Error('Illustrate engineering root must be an absolute path');
  }
  const requested = path.resolve(engineeringRoot);
  const resolved = realpathSync(requested);
  if (requested !== resolved || !lstatSync(resolved).isDirectory()) {
    throw new Error('Illustrate engineering root must be a real directory, not a symlink');
  }
  const suffix = path.join('Shared drives', 'Sapilio', 'Engineering');
  if (resolved !== suffix && !resolved.endsWith(`${path.sep}${suffix}`)) {
    throw new Error('Illustrate engineering root must be Shared drives/Sapilio/Engineering');
  }
  return resolved;
}

export function configureIllustrate({
  localState,
  engineeringRoot,
}: {
  localState: LocalState;
  engineeringRoot: string;
}): IllustrateConfig {
  const paths = illustratePaths(localState);
  const resolvedEngineeringRoot = validateEngineeringRoot(engineeringRoot);
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(paths.config), { recursive: true, mode: 0o700 });
  const previous = readJsonFile<Partial<IllustrateConfig>>(paths.config, 'Illustrate config');
  const config: IllustrateConfig = {
    schemaVersion: ILLUSTRATE_CONFIG_SCHEMA,
    serviceId: ILLUSTRATE_ID,
    host: '127.0.0.1',
    urlHost: 'localhost',
    port: DEFAULT_ILLUSTRATE_PORT,
    engineeringRoot: resolvedEngineeringRoot,
    healthPath: '/__health',
    ...(previous?.tunnel ? { tunnel: previous.tunnel } : {}),
  };
  writeJsonAtomic(paths.config, config);
  return config;
}

export function loadIllustrateConfig(localState: LocalState): IllustrateConfig {
  const paths = illustratePaths(localState);
  const config = readJsonFile<IllustrateConfig>(paths.config, 'Illustrate config');
  if (config === null) {
    throw new Error(
      [
        `Illustrate config is missing: ${paths.config}`,
        `${paths.config} に置いてください。初回は bin/illustrate configure --engineering-root <path> --confirm で作れます`,
      ].join('\n'),
    );
  }
  if (
    !config ||
    config.schemaVersion !== ILLUSTRATE_CONFIG_SCHEMA ||
    config.serviceId !== ILLUSTRATE_ID ||
    config.host !== '127.0.0.1' ||
    !Number.isSafeInteger(config.port) ||
    config.port < 1024 ||
    config.port > 65535 ||
    config.healthPath !== '/__health'
  ) {
    throw new Error(
      `Illustrate config is missing or invalid: ${paths.config}. Run illustrate configure.`,
    );
  }
  return { ...config, engineeringRoot: validateEngineeringRoot(config.engineeringRoot) };
}

interface ResolvedIllustrateFile {
  id: string;
  file: string;
  absolutePath: string;
  localUrl: string;
  route: string;
  serverUrl: string;
  /** ビューア（`/`）でこのHTMLを選んだ状態のURL。人間にはこれを渡す */
  viewerUrl: string;
  /** ビューアでこのHTMLを選んだ状態を表すhash（`#SOL-N/file.html`） */
  viewerHash: string;
}

/** `id`はLinearの識別子（issueの`SOL-N`、projectの`P-SOL-N`） */
export function resolveIllustrateFile({
  localState,
  id,
  file,
}: {
  localState: LocalState;
  id: string;
  file: string;
}): ResolvedIllustrateFile {
  const config = loadIllustrateConfig(localState);
  const resolved = resolveServedFile({
    engineeringRoot: config.engineeringRoot,
    id,
    relativeFile: file,
    htmlOnly: true,
  });
  const route = routeForServedFile(id, resolved.relativeFile);
  const viewerHash = hashFor({ id, file: resolved.relativeFile, mtime: 0 });
  return {
    id,
    file: resolved.relativeFile,
    absolutePath: resolved.absolutePath,
    localUrl: pathToFileURL(resolved.absolutePath).href,
    route,
    serverUrl: `http://${config.urlHost}:${config.port}${route}`,
    viewerUrl: `http://${config.urlHost}:${config.port}/${viewerHash}`,
    viewerHash,
  };
}

function sourceTreeSha(sourceRoot: string, runner: Runner): string {
  const relativeSource = path.relative(path.resolve(sourceRoot), SOURCE_DIRECTORY);
  if (
    relativeSource === '..' ||
    relativeSource.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeSource)
  ) {
    throw new Error('Illustrate runtime source is outside the selected source root');
  }
  const dirty = runner.run('git', ['status', '--porcelain', '--', relativeSource], {
    cwd: sourceRoot,
  });
  if (dirty.error || dirty.status !== 0 || dirty.stdout.trim()) {
    throw new Error('Illustrate runtime must be committed before install');
  }
  const result = runner.run('git', ['rev-parse', 'HEAD^{tree}'], { cwd: sourceRoot });
  if (!result.error && result.status === 0 && /^[a-f0-9]{40,64}$/.test(result.stdout.trim())) {
    return result.stdout.trim();
  }
  const hash = createHash('sha256');
  for (const name of RUNTIME_FILES) hash.update(readFileSync(path.join(SOURCE_DIRECTORY, name)));
  return hash.digest('hex');
}

/** 登録済みruntimeのfile一覧。登録したときのmanifestに従う（今のsourceでfileが増えても、古いruntimeを壊れ扱いにしない） */
function registeredRuntimeFiles(runtimeDirectory: string): string[] {
  const manifest = readJsonFile<{ files?: unknown }>(
    path.join(runtimeDirectory, 'manifest.json'),
    'Illustrate runtime manifest',
  );
  const files = manifest?.files;
  if (
    Array.isArray(files) &&
    files.every((name) => typeof name === 'string' && /^[\w.-]+$/.test(name))
  ) {
    return files as string[];
  }
  return RUNTIME_FILES;
}

function verifyRuntimeBundle(runtimeDirectory: string, files: string[]): boolean {
  for (const name of files) {
    const candidate = path.join(runtimeDirectory, name);
    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      throw new Error(`Illustrate runtime bundle is incomplete: ${candidate}`);
    }
  }
  return true;
}

interface InstallRuntimeRequest {
  localState: LocalState;
  sourceRoot: string;
  sha?: string | undefined;
  runner?: Runner;
}

export function installIllustrateRuntime({
  localState,
  sourceRoot,
  sha,
  runner = defaultRunner,
}: InstallRuntimeRequest): { sourceTreeSha: string; runtimeDirectory: string; activated: boolean } {
  const paths = illustratePaths(localState);
  loadIllustrateConfig(localState);
  const sourceSha = sha ?? sourceTreeSha(sourceRoot, runner);
  if (!/^[a-f0-9]{40,64}$/.test(sourceSha)) throw new Error('source tree SHA is invalid');
  const destination = path.join(paths.runtime, sourceSha);
  mkdirSync(paths.runtime, { recursive: true, mode: 0o700 });
  if (!existsSync(destination)) {
    const temporary = path.join(
      paths.runtime,
      `.tmp-${sourceSha}-${randomBytes(8).toString('hex')}`,
    );
    mkdirSync(temporary, { mode: 0o700 });
    try {
      for (const name of RUNTIME_FILES) {
        copyFileSync(path.join(SOURCE_DIRECTORY, name), path.join(temporary, name));
      }
      writeJsonAtomic(path.join(temporary, 'manifest.json'), {
        schemaVersion: 1,
        serviceId: ILLUSTRATE_ID,
        sourceTreeSha: sourceSha,
        installedAt: new Date().toISOString(),
        files: RUNTIME_FILES,
      });
      verifyRuntimeBundle(temporary, RUNTIME_FILES);
      renameSync(temporary, destination);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  } else {
    verifyRuntimeBundle(destination, registeredRuntimeFiles(destination));
  }
  let activated = false;
  if (!existsSync(paths.activeRuntime)) {
    writeJsonAtomic(paths.activeRuntime, { schemaVersion: 1, sourceTreeSha: sourceSha });
    activated = true;
  }
  return { sourceTreeSha: sourceSha, runtimeDirectory: destination, activated };
}

async function fetchHealth(
  config: IllustrateConfig,
  port: number = config.port,
): Promise<IllustrateHealth | null> {
  try {
    const response = await fetch(`http://${config.urlHost}:${port}${config.healthPath}`, {
      signal: AbortSignal.timeout(500),
    });
    if (!response.ok) return { foreignHttpService: true, responseStatus: response.status };
    try {
      return (await response.json()) as IllustrateHealth;
    } catch {
      return { foreignHttpService: true, responseStatus: response.status };
    }
  } catch {
    return null;
  }
}

function validHealth(
  health: IllustrateHealth | null,
  config: IllustrateConfig,
  sourceTreeSha: string,
  port: number = config.port,
): boolean {
  return (
    health?.schemaVersion === ILLUSTRATE_HEALTH_SCHEMA &&
    health.serviceId === ILLUSTRATE_ID &&
    health.port === port &&
    health.engineeringRoot === config.engineeringRoot &&
    health.sourceTreeSha === sourceTreeSha
  );
}

function activeRuntime(
  paths: IllustratePaths,
  { verify = true }: { verify?: boolean } = {},
): ActiveRuntime {
  const active = readJsonFile<{ schemaVersion?: number; sourceTreeSha?: string }>(
    paths.activeRuntime,
    'Illustrate active runtime',
  );
  if (
    active?.schemaVersion !== 1 ||
    typeof active.sourceTreeSha !== 'string' ||
    !/^[a-f0-9]{40,64}$/.test(active.sourceTreeSha)
  ) {
    throw new Error('Illustrate runtime is not installed');
  }
  const runtimeDirectory = path.join(paths.runtime, active.sourceTreeSha);
  if (verify) verifyRuntimeBundle(runtimeDirectory, registeredRuntimeFiles(runtimeDirectory));
  return { schemaVersion: 1, sourceTreeSha: active.sourceTreeSha, runtimeDirectory };
}

async function waitForHealth(
  config: IllustrateConfig,
  sourceTreeSha: string,
  port: number = config.port,
  attempts = 80,
): Promise<IllustrateHealth | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const health = await fetchHealth(config, port);
    if (validHealth(health, config, sourceTreeSha, port)) return health;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

/** issueのタイトルをLinearから取るときに、keyを渡してくれるcommand。無ければ空（タイトルは出ず、番号だけで動く） */
function secretRunPath(): string {
  const candidate = path.resolve(SOURCE_DIRECTORY, '../../../bin/secret-run');
  return existsSync(candidate) ? candidate : '';
}

function spawnRuntime({
  paths,
  config,
  runtime,
  port = config.port,
  stateFile = paths.process,
  detached = true,
}: {
  paths: IllustratePaths;
  config: IllustrateConfig;
  runtime: { sourceTreeSha: string; runtimeDirectory: string };
  port?: number;
  stateFile?: string;
  detached?: boolean;
}): { child: ChildProcess; identity: ProcessIdentity } {
  const output = openSync(paths.log, 'a');
  const child = spawn(
    process.execPath,
    [path.join(runtime.runtimeDirectory, 'runtime-server.ts')],
    {
      detached,
      env: {
        ...process.env,
        ILLUSTRATE_CONFIG: JSON.stringify({
          ...config,
          tunnel: undefined,
          port,
          dataRoots: paths.dataRoots,
        }),
        ILLUSTRATE_SOURCE_TREE_SHA: runtime.sourceTreeSha,
        ILLUSTRATE_SECRET_RUN: secretRunPath(),
      },
      stdio: ['ignore', output, output],
    },
  );
  closeSync(output);
  if (detached) child.unref();
  const identity = inspectProcess(child.pid ?? 0);
  writeJsonAtomic(stateFile, {
    schemaVersion: 1,
    sourceTreeSha: runtime.sourceTreeSha,
    processIdentity: identity,
    port,
  });
  return { child, identity };
}

interface IllustrateStatus {
  running: boolean;
  reusable: boolean;
  health: IllustrateHealth | null;
  configuredSourceTreeSha: string;
  processState: ProcessState | null;
  engineeringRoot: string;
  url: string;
}

export async function illustrateStatus(localState: LocalState): Promise<IllustrateStatus> {
  const paths = illustratePaths(localState);
  const config = loadIllustrateConfig(localState);
  const runtime = activeRuntime(paths);
  const health = await fetchHealth(config);
  const state = readJsonFile<ProcessState>(paths.process, 'Illustrate process state');
  return {
    running: validHealth(health, config, runtime.sourceTreeSha),
    reusable: validHealth(health, config, runtime.sourceTreeSha),
    health,
    configuredSourceTreeSha: runtime.sourceTreeSha,
    processState: state,
    engineeringRoot: config.engineeringRoot,
    url: `http://${config.urlHost}:${config.port}`,
  };
}

export async function ensureIllustrateRunning({
  localState,
}: {
  localState: LocalState;
}): Promise<{ reused: boolean; health: IllustrateHealth | null }> {
  const paths = illustratePaths(localState);
  const config = loadIllustrateConfig(localState);
  const runtime = activeRuntime(paths);
  const existing = await fetchHealth(config);
  if (validHealth(existing, config, runtime.sourceTreeSha)) {
    return { reused: true, health: existing };
  }
  if (existing)
    throw new Error(`fixed port ${config.port} is occupied by a different HTTP service`);
  return await withDirectoryLock(paths.serviceLock, async () => {
    const afterLock = await fetchHealth(config);
    if (validHealth(afterLock, config, runtime.sourceTreeSha)) {
      return { reused: true, health: afterLock };
    }
    if (afterLock) {
      throw new Error(`fixed port ${config.port} is occupied by a different HTTP service`);
    }
    const { child } = spawnRuntime({ paths, config, runtime });
    const health = await waitForHealth(config, runtime.sourceTreeSha);
    if (!health) {
      child.kill('SIGTERM');
      throw new Error(`Illustrate failed health check on fixed port ${config.port}`);
    }
    writeJsonAtomic(paths.process, {
      schemaVersion: 1,
      sourceTreeSha: runtime.sourceTreeSha,
      processIdentity: inspectProcess(child.pid ?? 0),
      port: config.port,
    });
    return { reused: false, health };
  });
}

async function stopRecordedProcess(
  paths: IllustratePaths,
): Promise<{ stopped: boolean; reason?: string; pid?: number }> {
  const state = readJsonFile<ProcessState>(paths.process, 'Illustrate process state');
  if (!state) return { stopped: false, reason: 'not-running' };
  assertProcessIdentity(state.processIdentity);
  process.kill(state.processIdentity.pid, 'SIGTERM');
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!inspectProcess(state.processIdentity.pid).alive) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (inspectProcess(state.processIdentity.pid).alive) throw new Error('Illustrate did not stop');
  rmSync(paths.process, { force: true });
  return { stopped: true, pid: state.processIdentity.pid };
}

export async function stopIllustrateMaintenance({
  localState,
}: {
  localState: LocalState;
}): Promise<{ stopped: boolean; reason?: string; pid?: number }> {
  return stopRecordedProcess(illustratePaths(localState));
}

export async function upgradeIllustrateRuntime({
  localState,
  sourceRoot,
  sha,
  runner = defaultRunner,
}: InstallRuntimeRequest): Promise<{
  upgraded: boolean;
  sourceTreeSha: string;
  health?: IllustrateHealth | null;
}> {
  const paths = illustratePaths(localState);
  const installed = installIllustrateRuntime({ localState, sourceRoot, sha, runner });
  const config = loadIllustrateConfig(localState);
  const current = activeRuntime(paths, { verify: false });
  if (current.sourceTreeSha === installed.sourceTreeSha) {
    return { upgraded: false, sourceTreeSha: current.sourceTreeSha };
  }
  const candidate = {
    sourceTreeSha: installed.sourceTreeSha,
    runtimeDirectory: installed.runtimeDirectory,
  };
  const probePort = 49152 + Math.floor(Math.random() * 12000);
  const probeState = path.join(paths.root, `probe-${process.pid}.json`);
  const { child } = spawnRuntime({
    paths,
    config,
    runtime: candidate,
    port: probePort,
    stateFile: probeState,
    detached: false,
  });
  const health = await waitForHealth(config, candidate.sourceTreeSha, probePort);
  child.kill('SIGTERM');
  rmSync(probeState, { force: true });
  if (!health) throw new Error('candidate Illustrate runtime failed preflight health check');
  writeJsonAtomic(paths.activeRuntime, {
    schemaVersion: 1,
    sourceTreeSha: candidate.sourceTreeSha,
  });
  await stopRecordedProcess(paths);
  const started = await ensureIllustrateRunning({ localState });
  return { upgraded: true, sourceTreeSha: candidate.sourceTreeSha, health: started.health };
}
