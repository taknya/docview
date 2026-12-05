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

import { loadSettings } from './settings.ts';

import {
  ensureDocviewRunning,
  docviewStatus,
  installDocviewRuntime,
  resolveDocviewFile,
  stopDocviewMaintenance,
  upgradeDocviewRuntime,
} from './service.ts';
import {
  docviewExternalUrl,
  docviewExternalViewerUrl,
  publishDocview,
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
    .command('resolve')
    .description('issue・projectのHTMLの、local file URLと、serverのURL（直URLとビューア）')
    .option('--id <id>', '識別子（設定のnamespacesの接頭辞＋番号。例：ABC-12）')
    .option('--file <file>', '識別子のdirectoryからの相対path（.html）')
    .option('--external', 'tunnel越しのURLも返す', false)
    .action((options: Options) => {
      const state = settings();
      const resolved = resolveDocviewFile({
        settings: state,
        id: requireOption(options, 'id'),
        file: requireOption(options, 'file'),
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
    .description('外部公開：Docviewのtunnelを起こす（動いていれば使い回す）')
    .action(async () => {
      output('publish', await publishDocview({ settings: settings() }, context.ngrok()));
    });

  program
    .command('unpublish')
    .description('外部公開を止める：Docviewのtunnelを止める（公開していなければ何もしない）')
    .action(async () => {
      output('unpublish', await unpublishDocview({ settings: settings() }, context.ngrok()));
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
      output(
        'upgrade-maintenance',
        await upgradeDocviewRuntime({
          settings: settings(),
        }),
      );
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
