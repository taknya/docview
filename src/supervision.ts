// launchdによる常駐。`docview service install`で、server・check（・公開中ならtunnel）をlaunchdに載せる。
// serverは手前で動かし（`docview serve`）、落ちたらlaunchdがすぐ起こし直す。checkは60秒ごとに応答を見て、固まっていたら起こし直す。

import { mkdirSync } from 'node:fs';

import {
  activeRuntime,
  docviewPaths,
  ensureDocviewRunning,
  fetchHealth,
  installDocviewRuntime,
  loadDocviewConfig,
  spawnRuntime,
  stopRecordedProcess,
  validHealth,
  waitForHealth,
  type DocviewHealth,
} from './service.ts';
import { createLaunchd, type JobInfo, type JobName, type JobSpec, LABELS } from './launchd.ts';
import { createNgrok, isNgrokRunning, readJsonFile, type TunnelState } from './platform.ts';
import type { Settings } from './settings.ts';
import { tunnelJobSpec, unpublishDocview } from './tunnel.ts';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 落ちてから起こし直すまでの最短の間隔（秒）。既定の10秒だと、10秒以内に戻れない */
const SERVER_THROTTLE_SECONDS = 1;
const CHECK_INTERVAL_SECONDS = 60;

function jobSpecs(settings: Settings): Record<'server' | 'check', JobSpec> {
  const { root } = docviewPaths(settings);
  return {
    server: {
      command: ['serve'],
      keepAlive: true,
      throttle: SERVER_THROTTLE_SECONDS,
      materializeDataless: true,
      log: `${root}/launchd-server.log`,
    },
    check: {
      command: ['service', 'check'],
      startInterval: CHECK_INTERVAL_SECONDS,
      log: `${root}/launchd-check.log`,
    },
  };
}

/** 常駐server。launchdが手前で動かす：runtimeを子processで動かし、落ちたらerrorで終わる（launchdが起こし直す） */
export async function serveDocview({ settings }: { settings: Settings }): Promise<void> {
  const paths = docviewPaths(settings);
  const config = loadDocviewConfig(settings);
  const runtime = activeRuntime(paths);
  if (await fetchHealth(config)) {
    // 別のprocessがportを使っている。すぐ再試行すると空回りするので、少し待ってから止まる
    await delay(5000);
    throw new Error(`fixed port ${config.port} is already in use`);
  }
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  const { child } = spawnRuntime({
    paths,
    secretRun: settings.secretRun,
    config,
    runtime,
    detached: false,
  });
  await new Promise<void>((resolve, reject) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      child.kill('SIGTERM');
      // 固まった（SIGSTOP）子はSIGTERMを受けられないので、待たずに止める
      setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (stopping) resolve();
      else reject(new Error(`Docview server exited (${signal ?? `code ${code}`})`));
    });
  });
}

/** 60秒ごとのcheck。応答が無ければ、少し待って確かめ直し、それでも無ければ起こし直す。止めたserver（jobが外れている）は起こさない */
export async function checkDocviewService({
  settings,
}: {
  settings: Settings;
}): Promise<{ action: 'ok' | 'skipped' | 'restarted'; reason?: string }> {
  const launchd = createLaunchd();
  if (!launchd.info('server').loaded) return { action: 'skipped', reason: 'server-not-loaded' };
  const config = loadDocviewConfig(settings);
  // 応答が返ればよい（版の違いは見ない）。固まっていれば、timeoutで返らない
  const responds = async () =>
    (await fetchHealth(config, config.port, 8000))?.serviceId === 'docview';
  if (await responds()) return { action: 'ok' };
  await delay(5000);
  if (await responds()) return { action: 'ok' };
  if (await fetchHealth(config, config.port, 1000)) {
    return { action: 'skipped', reason: 'port-occupied-by-another-service' };
  }
  launchd.kickstart('server', { kill: true });
  const runtime = activeRuntime(docviewPaths(settings));
  const health = await waitForHealth(config, runtime.sourceTreeSha, config.port, 200);
  if (!health) throw new Error('Docview did not respond after restart');
  return { action: 'restarted' };
}

type Launchd = ReturnType<typeof createLaunchd>;

/** plistを書き、変わったか載っていなければ載せ直す */
async function registerJobs(
  settings: Settings,
  launchd: Launchd,
  jobs: readonly JobName[],
): Promise<JobName[]> {
  const specs: Record<JobName, JobSpec> = {
    ...jobSpecs(settings),
    tunnel: tunnelJobSpec(settings),
  };
  const reloaded: JobName[] = [];
  for (const job of jobs) {
    const changed = launchd.write(job, specs[job]);
    const loaded = launchd.info(job).loaded;
    if (loaded && !changed) continue;
    if (loaded) await launchd.unload(job);
    await launchd.load(job);
    reloaded.push(job);
  }
  return reloaded;
}

export async function installDocviewService({ settings }: { settings: Settings }): Promise<{
  jobs: Record<string, string>;
  reloaded: JobName[];
  runtime: { sourceTreeSha: string; activated: boolean };
  health: DocviewHealth | null;
}> {
  const launchd = createLaunchd();
  const paths = docviewPaths(settings);
  const config = loadDocviewConfig(settings);
  const runtime = installDocviewRuntime({ settings });
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  // これまでの手での起動（記録したprocess）がportを使っていると、launchdのserverが起きられない
  if (!launchd.info('server').loaded && (await fetchHealth(config))) {
    await stopRecordedProcess(paths);
    for (let attempt = 0; attempt < 40 && (await fetchHealth(config)); attempt += 1) {
      await delay(250);
    }
    if (await fetchHealth(config)) {
      throw new Error(
        `fixed port ${config.port} is used by a process docview did not record; stop it, then run again`,
      );
    }
  }
  // tunnelは、公開中（plistがある）のときだけ更新する。ここでは公開しない
  const jobs: JobName[] = [
    'server',
    'check',
    ...(launchd.installed('tunnel') ? (['tunnel'] as const) : []),
  ];
  const reloaded = await registerJobs(settings, launchd, jobs);
  const { health } = await ensureDocviewRunning({ settings });
  return {
    jobs: Object.fromEntries(jobs.map((job) => [job, LABELS[job]])),
    reloaded,
    runtime: { sourceTreeSha: runtime.sourceTreeSha, activated: runtime.activated },
    health,
  };
}

/** 版を上げたあと、載せているjobのplist（この版のCLIのpath）を更新する。載せていなければ何もしない */
export async function refreshDocviewService({
  settings,
}: {
  settings: Settings;
}): Promise<JobName[]> {
  const launchd = createLaunchd();
  if (!launchd.installed('server')) return [];
  const jobs = (['server', 'check', 'tunnel'] as const).filter((job) => launchd.installed(job));
  return registerJobs(settings, launchd, jobs);
}

export async function uninstallDocviewService({ settings }: { settings: Settings }): Promise<{
  removed: JobName[];
}> {
  const launchd = createLaunchd();
  const removed: JobName[] = [];
  // checkを先に外す（server・tunnelを止めたあとで起こし直されないように）
  await launchd.unload('check');
  if (launchd.installed('tunnel')) await unpublishDocview({ settings }, createNgrok());
  for (const job of ['check', 'tunnel', 'server'] as const) {
    const wasInstalled = launchd.installed(job);
    await launchd.unload(job);
    launchd.remove(job);
    if (wasInstalled) removed.push(job);
  }
  return { removed };
}

export async function serviceStatus({ settings }: { settings: Settings }): Promise<{
  jobs: Record<JobName, JobInfo & { label: string }>;
  healthy: boolean;
  url: string;
  tunnel: { running: boolean; domain?: string };
}> {
  const launchd = createLaunchd();
  const config = loadDocviewConfig(settings);
  const paths = docviewPaths(settings);
  const info = (job: JobName) => ({ label: LABELS[job], ...launchd.info(job) });
  let healthy = false;
  try {
    const runtime = activeRuntime(paths);
    healthy = validHealth(await fetchHealth(config), config, runtime.sourceTreeSha);
  } catch {}
  const record = readJsonFile<TunnelState>(paths.tunnelRecord, 'tunnel state');
  const tunnel = record && isNgrokRunning(record, createNgrok()) ? record : null;
  return {
    jobs: { server: info('server'), check: info('check'), tunnel: info('tunnel') },
    healthy,
    url: `http://${config.urlHost}:${config.port}`,
    tunnel: { running: tunnel !== null, ...(tunnel ? { domain: tunnel.domain } : {}) },
  };
}
