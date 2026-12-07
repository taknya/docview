// `docview`の命令の木。共有フォルダのHTMLを配信するmachine serviceのruntime・起動・外部公開と、
// URLの解決。testはbuildProgramで木を組み、`DocviewContext`を差し替えて外部commandとngrokを偽物にする。

import {
  type CliIo,
  COMMAND_EXIT,
  createNgrok,
  defaultRunner,
  type Ngrok,
  processIo,
  type Runner,
  UsageError,
  writeJson,
} from './platform.ts';
import { Command, CommanderError } from 'commander';

import { createDoc } from './new-doc.ts';
import { isDocId } from './path-policy.ts';
import { loadSettings } from './settings.ts';

import {
  ensureDocviewRunning,
  docviewStatus,
  installDocviewRuntime,
  loadDocviewConfig,
  resolveDocviewFile,
  stopDocviewMaintenance,
  upgradeDocviewRuntime,
} from './service.ts';
import {
  checkDocviewService,
  installDocviewService,
  refreshDocviewService,
  serveDocview,
  serviceStatus,
  uninstallDocviewService,
} from './supervision.ts';
import {
  docviewExternalUrl,
  docviewExternalViewerUrl,
  publishDocview,
  serveDocviewTunnel,
  unpublishDocview,
} from './tunnel.ts';

/** commandが使う環境。testは、ここを差し替えて外部commandとngrokを偽物にする */
interface DocviewContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  runner: Runner;
  io: CliIo;
  ngrok(): Ngrok;
}

export function createContext(overrides: Partial<DocviewContext> = {}): DocviewContext {
  const runner = overrides.runner ?? defaultRunner;
  return {
    cwd: process.cwd(),
    env: process.env,
    io: processIo,
    ngrok: () => createNgrok({ runner }),
    ...overrides,
    runner,
  };
}

type Options = Record<string, unknown>;

const collect = (value: string, previous: string[]): string[] => [...previous, value];

function requireOption(options: Options, name: string, key: string = name): string {
  const value = options[key];
  if (typeof value !== 'string' || value.length === 0)
    throw new UsageError(`--${name} is required`);
  return value;
}

function requireConfirmation(options: Options, operation: string): void {
  if (options.confirm !== true) throw new UsageError(`${operation} requires --confirm`);
}

export function buildProgram(context: DocviewContext): Command {
  const settings = () => loadSettings(context.env);
  const output = (command: string, result: object) =>
    writeJson(context.io, { command: `docview ${command}`, ...result });

  const program = new Command('docview')
    .description('共有フォルダ以下のHTMLを配信するmachine service')
    .showHelpAfterError()
    .exitOverride();

  program
    .command('install')
    .description('この版のruntimeを登録する（常駐serverは切り替えない）')
    .option('--confirm', '実行する', false)
    .action((options: Options) => {
      requireConfirmation(options, 'docview install');
      output(
        'install',
        installDocviewRuntime({
          settings: settings(),
        }),
      );
    });

  program
    .command('new')
    .description('資料の箱（Reports/<id>/）を作り、`<page>.html`の雛形を置く（index.htmlは作らない）。id・dir・file・urlを返す（serverが止まっていても作れる）')
    .requiredOption('--title <title>', '資料の題（`<title>`）')
    .requiredOption('--page <page>', '資料の名前（`<名前>.html`になる。意味のある名前。index不可）')
    .option('--ref <ref>', '関係する仕事（item:518・ABC-12など。何度でも）', collect, [] as string[])
    .option('--json', 'JSONで返す', false)
    .action((options: Options) => {
      const state = settings();
      const config = loadDocviewConfig(state);
      const created = createDoc({
        engineeringRoot: config.engineeringRoot,
        title: String(options.title),
        page: String(options.page),
        refs: options.ref as string[],
      });
      const url = `http://${config.urlHost}:${config.port}/#${created.id}`;
      if (options.json === true) output('new', { ...created, url });
      else context.io.stdout(`${created.id}\n${created.dir}\n${url}\n`);
    });

  program
    .command('resolve')
    .description('資料のURLを返す（`docview resolve <id>`）。旧のissue・projectのHTMLは`--id`と`--file`')
    .argument('[id]', '資料のID（6文字）')
    .option('--id <id>', '旧の識別子（設定のnamespacesの接頭辞＋番号。例：ABC-12）')
    .option('--file <file>', '旧の識別子のdirectoryからの相対path（.html）')
    .option('--external', 'tunnel越しのURLも返す', false)
    .action((positional: string | undefined, options: Options) => {
      const state = settings();
      const id = positional ?? requireOption(options, 'id');
      const resolved = resolveDocviewFile({
        settings: state,
        id,
        ...(isDocId(id) ? {} : { file: requireOption(options, 'file') }),
      });
      output('resolve', {
        ...resolved,
        ...(options.external === true
          ? {
              externalUrl: docviewExternalUrl(state, resolved.route),
              externalViewerUrl: docviewExternalViewerUrl(state, resolved.viewerHash),
            }
          : {}),
      });
    });

  program
    .command('ensure-running')
    .description('serverが落ちている時だけ起動する')
    .option('--confirm', '実行する', false)
    .action(async (options: Options) => {
      requireConfirmation(options, 'docview ensure-running');
      output('ensure-running', await ensureDocviewRunning({ settings: settings() }));
    });

  program
    .command('status')
    .description('serverの状態と設定')
    .action(async () => {
      output('status', await docviewStatus(settings()));
    });

  program
    .command('publish')
    .description('外部公開：Docviewのtunnelを起こす（動いていれば使い回す）。launchdに載せるので、再起動しても公開中のときだけ戻る')
    .action(async () => {
      output('publish', await publishDocview({ settings: settings() }, context.ngrok()));
    });

  program
    .command('unpublish')
    .description('外部公開を止める：Docviewのtunnelを止め、launchdのjobも消す（公開していなければ何もしない）')
    .action(async () => {
      output('unpublish', await unpublishDocview({ settings: settings() }, context.ngrok()));
    });

  program
    .command('serve')
    .description('serverを手前で動かす（launchdが呼ぶ。落ちたら、errorで終わる）')
    .action(async () => {
      await serveDocview({ settings: settings() });
    });

  program
    .command('serve-tunnel', { hidden: true })
    .description('tunnelを手前で動かす（launchdが呼ぶ。落ちたら、errorで終わる）')
    .action(async () => {
      await serveDocviewTunnel({ settings: settings() });
    });

  const service = program
    .command('service')
    .description('launchdに載せて常駐させる（server・check。公開中ならtunnel）');

  service
    .command('install')
    .description('launchdに登録して、serverを起こす（やり直しても同じ）')
    .action(async () => {
      output('service install', await installDocviewService({ settings: settings() }));
    });

  service
    .command('uninstall')
    .description('launchdの登録を外す（公開中ならtunnelも止める）')
    .action(async () => {
      output('service uninstall', await uninstallDocviewService({ settings: settings() }));
    });

  service
    .command('status')
    .description('launchdの登録と、serverの応答')
    .action(async () => {
      output('service status', await serviceStatus({ settings: settings() }));
    });

  service
    .command('check')
    .description('serverの応答を見て、固まっていれば起こし直す（launchdが60秒ごとに呼ぶ）')
    .action(async () => {
      const result = await checkDocviewService({ settings: settings() });
      if (result.action !== 'ok') output('service check', result);
    });

  program
    .command('stop-maintenance')
    .description('メンテナンス：記録したserverを止める')
    .option('--confirm', '実行する', false)
    .action(async (options: Options) => {
      requireConfirmation(options, 'docview stop-maintenance');
      output('stop-maintenance', await stopDocviewMaintenance({ settings: settings() }));
    });

  program
    .command('upgrade-maintenance')
    .description('メンテナンス：新しいruntimeを動作確認してから常駐serverを切り替える')
    .option('--confirm', '実行する', false)
    .action(async (options: Options) => {
      requireConfirmation(options, 'docview upgrade-maintenance');
      const upgraded = await upgradeDocviewRuntime({ settings: settings() });
      // launchdに載せていれば、この版のCLIのpathへplistを更新する
      const refreshed = await refreshDocviewService({ settings: settings() });
      output('upgrade-maintenance', { ...upgraded, refreshedJobs: refreshed });
    });

  return program;
}

export async function runCli(
  argv: readonly string[],
  context: DocviewContext = createContext(),
): Promise<number> {
  try {
    await buildProgram(context).parseAsync([...argv], { from: 'user' });
    return COMMAND_EXIT.completed;
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode === 0 ? 0 : COMMAND_EXIT.usage;
    }
    if (error instanceof UsageError) {
      context.io.stderr(`${error.message}\n`);
      return COMMAND_EXIT.usage;
    }
    context.io.stderr(`${(error as Error).message}\n`);
    return COMMAND_EXIT.incomplete;
  }
}
