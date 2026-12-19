// Docview：共有フォルダ以下のHTMLと、設定の置き場（`/data/<置き場>/…`）の音声・動画・画像を配信する、machineに1つの常駐service。
// 設定（人の値）は`~/.config/docview/config.json`、runtime・processの記録は設定の`stateDir`に置く。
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

import { createIllustrationIndex } from './index-scan.ts';
import {
  assertProcessIdentity,
  inspectProcess,
  type ProcessIdentity,
  readJsonFile,
  withDirectoryLock,
  writeJsonAtomic,
} from './platform.ts';
import {
  type DataRoots,
  type Namespace,
  setNamespaces,
  isDocId,
  resolveServedFile,
  routeForServedFile,
} from './path-policy.ts';
import { assertRequired, type Settings } from './settings.ts';
import { hashFor } from './viewer-model.js';
import { createLaunchd, type Launchd } from './launchd.ts';

const DOCVIEW_ID = 'docview';
const DOCVIEW_HEALTH_SCHEMA = 3;
const DOCVIEW_CONFIG_SCHEMA = 3;
const DEFAULT_DOCVIEW_PORT = 41783;

const SOURCE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
/** runtime directoryへcopyするfile。互いだけをimportし、単独の`node runtime-server.ts`で動く。viewer.html・viewer-model.jsはブラウザへ返す */
const RUNTIME_FILES = [
  'runtime-server.ts',
  'path-policy.ts',
  'index-scan.ts',
  'markdown.ts',
  'marked.js',
  'scan-service.ts',
  'scan-worker.ts',
  'issue-titles.ts',
  'viewer.html',
  'viewer-model.js',
  'link-policy.js',
];

export interface DocviewPaths {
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
  /** `/data/<置き場>/…`で配る置き場の入口（設定の`dataRoots`） */
  dataRoots: DataRoots;
}

export interface DocviewConfig {
  schemaVersion: number;
  serviceId: string;
  host: string;
  urlHost: string;
  port: number;
  engineeringRoot: string;
  healthPath: string;
  /** 配信する識別子の種類（設定のnamespaces） */
  namespaces: Namespace[];
  /** issueのタイトルを引くLinearのteam key */
  linearTeam?: string;
  /** 外部公開のtunnel。公開しないなら無い */
  tunnel?: { domain: string; trafficPolicy: unknown };
}

export interface DocviewHealth {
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

export interface ActiveRuntime {
  schemaVersion: number;
  sourceTreeSha: string;
  runtimeDirectory: string;
}

export interface ProcessState {
  schemaVersion: number;
  sourceTreeSha: string;
  processIdentity: ProcessIdentity;
  port: number;
}

export function docviewPaths(settings: Settings): DocviewPaths {
  const root = settings.stateDir;
  return {
    root,
    config: settings.configFile,
    runtime: path.join(root, 'runtime'),
    activeRuntime: path.join(root, 'active-runtime.json'),
    process: path.join(root, 'process.json'),
    log: path.join(root, 'server.log'),
    serviceLock: path.join(root, '.service.lock'),
    tunnelRecord: path.join(root, 'ngrok.json'),
    tunnelLock: path.join(root, '.tunnel.lock'),
    tunnelLog: path.join(root, 'ngrok.log'),
    trafficPolicy: path.join(root, 'traffic-policy.json'),
    dataRoots: settings.dataRoots,
  };
}

/** 公開root（共有フォルダ）。識別子ごとのdirectoryは、設定のnamespacesの置き場の下に置く */
function validateEngineeringRoot(engineeringRoot: string | undefined): string {
  if (!engineeringRoot || !path.isAbsolute(engineeringRoot)) {
    throw new Error('Docview engineering root must be an absolute path');
  }
  const requested = path.resolve(engineeringRoot);
  const resolved = realpathSync(requested);
  if (requested !== resolved || !lstatSync(resolved).isDirectory()) {
    throw new Error('Docview engineering root must be a real directory, not a symlink');
  }
  return resolved;
}

export function loadDocviewConfig(settings: Settings): DocviewConfig {
  assertRequired(settings);
  if (!Number.isSafeInteger(settings.port) || settings.port < 1024 || settings.port > 65535) {
    throw new Error(`Docview port is invalid: ${settings.port} (${settings.configFile})`);
  }
  const namespaces = settings.namespaces as Namespace[];
  setNamespaces(namespaces);
  return {
    schemaVersion: DOCVIEW_CONFIG_SCHEMA,
    serviceId: DOCVIEW_ID,
    host: '127.0.0.1',
    urlHost: 'localhost',
    port: settings.port,
    engineeringRoot: validateEngineeringRoot(settings.engineeringRoot),
    healthPath: '/__health',
    namespaces,
    ...(settings.linearTeam ? { linearTeam: settings.linearTeam } : {}),
    ...(settings.tunnel ? { tunnel: settings.tunnel } : {}),
  };
}

interface ResolvedDocviewFile {
  id: string;
  file: string;
  absolutePath: string;
  localUrl: string;
  route: string;
  serverUrl: string;
  /** ビューア（`/`）でこのHTMLを選んだ状態のURL。人間にはこれを渡す */
  viewerUrl: string;
  /** ビューアでこのHTMLを選んだ状態を表すhash（`#<id>/file.html`） */
  viewerHash: string;
}

/** `id`は識別子（設定のnamespacesの接頭辞＋番号。例：`ABC-12`） */
export function resolveDocviewFile({
  settings,
  id,
  file,
}: {
  settings: Settings;
  id: string;
  /** 資料の箱（6文字のID）で省略すると、`index.html`があればそれ、無ければ箱の直下で更新が最新の1本 */
  file?: string;
}): ResolvedDocviewFile {
  const config = loadDocviewConfig(settings);
  let relativeFile = file ?? 'index.html';
  if (file === undefined && isDocId(id)) {
    const files = createIllustrationIndex({ engineeringRoot: config.engineeringRoot })
      .list()
      .filter((entry) => entry.kind === 'doc' && entry.id === id);
    if (files.length > 0 && !files.some((entry) => entry.file === 'index.html')) {
      relativeFile = files.reduce((latest, entry) => (entry.mtime > latest.mtime ? entry : latest)).file;
    }
  }
  const resolved = resolveServedFile({
    engineeringRoot: config.engineeringRoot,
    id,
    relativeFile,
    htmlOnly: file !== undefined || !/\.md$/i.test(relativeFile),
  });
  const route = routeForServedFile(id, resolved.relativeFile);
  const viewerHash = hashFor({
    id,
    file: resolved.relativeFile,
    mtime: 0,
    ...(isDocId(id) ? { kind: 'doc' as const } : {}),
  });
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

/** runtimeのfileの内容から決める版。同じ内容なら同じ値で、内容が変わるとruntimeが入れ替わる */
function sourceTreeSha(): string {
  const hash = createHash('sha256');
  for (const name of RUNTIME_FILES) {
    hash.update(name);
    hash.update(readFileSync(path.join(SOURCE_DIRECTORY, name)));
  }
  return hash.digest('hex');
}

/** 登録済みruntimeのfile一覧。登録したときのmanifestに従う（今のsourceでfileが増えても、古いruntimeを壊れ扱いにしない） */
function registeredRuntimeFiles(runtimeDirectory: string): string[] {
  const manifest = readJsonFile<{ files?: unknown }>(
    path.join(runtimeDirectory, 'manifest.json'),
    'Docview runtime manifest',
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
      throw new Error(`Docview runtime bundle is incomplete: ${candidate}`);
    }
  }
  return true;
}

interface InstallRuntimeRequest {
  settings: Settings;
}

export function installDocviewRuntime({ settings }: InstallRuntimeRequest): {
  sourceTreeSha: string;
  runtimeDirectory: string;
  activated: boolean;
} {
  const paths = docviewPaths(settings);
  loadDocviewConfig(settings);
  const sourceSha = sourceTreeSha();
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
        serviceId: DOCVIEW_ID,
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
    writeJsonAtomic(paths.activeRuntime, {
      schemaVersion: 1,
      sourceTreeSha: sourceSha,
    });
    activated = true;
  }
  return { sourceTreeSha: sourceSha, runtimeDirectory: destination, activated };
}

export async function fetchHealth(
  config: DocviewConfig,
  port: number = config.port,
  timeoutMs = 500,
): Promise<DocviewHealth | null> {
  try {
    const response = await fetch(`http://${config.urlHost}:${port}${config.healthPath}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { foreignHttpService: true, responseStatus: response.status };
    try {
      return (await response.json()) as DocviewHealth;
    } catch {
      return { foreignHttpService: true, responseStatus: response.status };
    }
  } catch {
    return null;
  }
}

export function validHealth(
  health: DocviewHealth | null,
  config: DocviewConfig,
  sourceTreeSha: string,
  port: number = config.port,
): boolean {
  return (
    health?.schemaVersion === DOCVIEW_HEALTH_SCHEMA &&
    health.serviceId === DOCVIEW_ID &&
    health.port === port &&
    health.engineeringRoot === config.engineeringRoot &&
    health.sourceTreeSha === sourceTreeSha
  );
}

export function activeRuntime(
  paths: DocviewPaths,
  { verify = true }: { verify?: boolean } = {},
): ActiveRuntime {
  const active = readJsonFile<{
    schemaVersion?: number;
    sourceTreeSha?: string;
  }>(paths.activeRuntime, 'Docview active runtime');
  if (
    active?.schemaVersion !== 1 ||
    typeof active.sourceTreeSha !== 'string' ||
    !/^[a-f0-9]{40,64}$/.test(active.sourceTreeSha)
  ) {
    throw new Error('Docview runtime is not installed');
  }
  const runtimeDirectory = path.join(paths.runtime, active.sourceTreeSha);
  if (verify) verifyRuntimeBundle(runtimeDirectory, registeredRuntimeFiles(runtimeDirectory));
  return {
    schemaVersion: 1,
    sourceTreeSha: active.sourceTreeSha,
    runtimeDirectory,
  };
}

export async function waitForHealth(
  config: DocviewConfig,
  sourceTreeSha: string,
  port: number = config.port,
  attempts = 80,
): Promise<DocviewHealth | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const health = await fetchHealth(config, port);
    if (validHealth(health, config, sourceTreeSha, port)) return health;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

export function spawnRuntime({
  paths,
  secretRun,
  config,
  runtime,
  port = config.port,
  stateFile = paths.process,
  detached = true,
}: {
  paths: DocviewPaths;
  secretRun: string;
  config: DocviewConfig;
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
        DOCVIEW_CONFIG: JSON.stringify({
          ...config,
          tunnel: undefined,
          port,
          dataRoots: paths.dataRoots,
          headCacheFile: path.join(paths.root, 'head-cache.json'),
        }),
        DOCVIEW_SOURCE_TREE_SHA: runtime.sourceTreeSha,
        DOCVIEW_SECRET_RUN: secretRun,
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

interface DocviewStatus {
  running: boolean;
  reusable: boolean;
  health: DocviewHealth | null;
  configuredSourceTreeSha: string;
  processState: ProcessState | null;
  engineeringRoot: string;
  url: string;
}

export async function docviewStatus(settings: Settings): Promise<DocviewStatus> {
  const paths = docviewPaths(settings);
  const config = loadDocviewConfig(settings);
  const runtime = activeRuntime(paths);
  const health = await fetchHealth(config);
  const state = readJsonFile<ProcessState>(paths.process, 'Docview process state');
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

export async function ensureDocviewRunning({
  settings,
}: {
  settings: Settings;
}): Promise<{ reused: boolean; health: DocviewHealth | null }> {
  const paths = docviewPaths(settings);
  const config = loadDocviewConfig(settings);
  const runtime = activeRuntime(paths);
  const existing = await fetchHealth(config);
  if (validHealth(existing, config, runtime.sourceTreeSha)) {
    return { reused: true, health: existing };
  }
  if (existing)
    throw new Error(`fixed port ${config.port} is occupied by a different HTTP service`);
  const launchd = createLaunchd();
  if (launchd.installed('server')) {
    return await startViaLaunchd(launchd, config, runtime.sourceTreeSha);
  }
  return await withDirectoryLock(paths.serviceLock, async () => {
    const afterLock = await fetchHealth(config);
    if (validHealth(afterLock, config, runtime.sourceTreeSha)) {
      return { reused: true, health: afterLock };
    }
    if (afterLock) {
      throw new Error(`fixed port ${config.port} is occupied by a different HTTP service`);
    }
    const { child } = spawnRuntime({ paths, secretRun: settings.secretRun, config, runtime });
    const health = await waitForHealth(config, runtime.sourceTreeSha);
    if (!health) {
      child.kill('SIGTERM');
      throw new Error(`Docview failed health check on fixed port ${config.port}`);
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

/** launchdに載せたserverを起こす。載っていなければ載せ、載っていれば起こす。応答しなければ、止めてから起こし直す */
async function startViaLaunchd(
  launchd: Launchd,
  config: DocviewConfig,
  sourceTreeSha: string,
): Promise<{ reused: boolean; health: DocviewHealth | null }> {
  for (const kill of [false, true]) {
    if (!launchd.info('server').loaded) await launchd.load('server');
    else launchd.kickstart('server', { kill });
    const health = await waitForHealth(config, sourceTreeSha, config.port, 200);
    if (health) return { reused: false, health };
  }
  throw new Error(`Docview failed health check on fixed port ${config.port}`);
}

export async function stopRecordedProcess(
  paths: DocviewPaths,
): Promise<{ stopped: boolean; reason?: string; pid?: number }> {
  const state = readJsonFile<ProcessState>(paths.process, 'Docview process state');
  if (!state) return { stopped: false, reason: 'not-running' };
  assertProcessIdentity(state.processIdentity);
  process.kill(state.processIdentity.pid, 'SIGTERM');
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!inspectProcess(state.processIdentity.pid).alive) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (inspectProcess(state.processIdentity.pid).alive) throw new Error('Docview did not stop');
  rmSync(paths.process, { force: true });
  return { stopped: true, pid: state.processIdentity.pid };
}

/** launchdのserverを止めて起こし直し、応答を待つ */
async function restartViaLaunchd(
  launchd: Launchd,
  config: DocviewConfig,
  sourceTreeSha: string,
): Promise<DocviewHealth> {
  if (!launchd.info('server').loaded) await launchd.load('server');
  else launchd.kickstart('server', { kill: true });
  const health = await waitForHealth(config, sourceTreeSha, config.port, 200);
  if (!health) throw new Error(`Docview failed health check on fixed port ${config.port}`);
  return health;
}

export async function stopDocviewMaintenance({
  settings,
}: {
  settings: Settings;
}): Promise<{ stopped: boolean; reason?: string; pid?: number }> {
  const paths = docviewPaths(settings);
  const launchd = createLaunchd();
  // launchdに載せたserverは、載せたjobを外して止める（載せたままだと、止めても起こし直される）
  if (launchd.installed('server') && (await launchd.unload('server'))) {
    rmSync(paths.process, { force: true });
    return { stopped: true };
  }
  return stopRecordedProcess(paths);
}

export async function upgradeDocviewRuntime({ settings }: InstallRuntimeRequest): Promise<{
  upgraded: boolean;
  sourceTreeSha: string;
  health?: DocviewHealth | null;
}> {
  const paths = docviewPaths(settings);
  const installed = installDocviewRuntime({ settings });
  const config = loadDocviewConfig(settings);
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
    secretRun: settings.secretRun,
    config,
    runtime: candidate,
    port: probePort,
    stateFile: probeState,
    detached: false,
  });
  const health = await waitForHealth(config, candidate.sourceTreeSha, probePort);
  child.kill('SIGTERM');
  rmSync(probeState, { force: true });
  if (!health) throw new Error('candidate Docview runtime failed preflight health check');
  writeJsonAtomic(paths.activeRuntime, {
    schemaVersion: 1,
    sourceTreeSha: candidate.sourceTreeSha,
  });
  const launchd = createLaunchd();
  if (launchd.installed('server')) {
    // launchdのserverを、新しいruntimeで起こし直す
    const started = await restartViaLaunchd(launchd, config, candidate.sourceTreeSha);
    return { upgraded: true, sourceTreeSha: candidate.sourceTreeSha, health: started };
  }
  await stopRecordedProcess(paths);
  const started = await ensureDocviewRunning({ settings });
  return {
    upgraded: true,
    sourceTreeSha: candidate.sourceTreeSha,
    health: started.health,
  };
}
