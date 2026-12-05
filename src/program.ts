// `bin/illustrate`の命令の木。共有ドライブのHTMLを配信するmachine serviceの設定・runtime・起動・外部公開と、
// URLの解決。testはbuildProgramで木を組み、`IllustrateContext`を差し替えて外部commandとngrokを偽物にする。

import path from 'node:path';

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
  configureIllustrate,
  ensureIllustrateRunning,
  illustrateStatus,
  installIllustrateRuntime,
  resolveIllustrateFile,
  stopIllustrateMaintenance,
  upgradeIllustrateRuntime,
} from './service.ts';
import {
  illustrateExternalUrl,
  illustrateExternalViewerUrl,
  publishIllustrate,
  unpublishIllustrate,
} from './tunnel.ts';

/** commandが使う環境。testは、ここを差し替えて外部commandとngrokを偽物にする */
interface IllustrateContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  runner: Runner;
  io: CliIo;
  ngrok(): Ngrok;
}

export function createContext(overrides: Partial<IllustrateContext> = {}): IllustrateContext {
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

export function buildProgram(context: IllustrateContext): Command {
  const settings = () => loadSettings(context.env);
  const output = (command: string, result: object) =>
    writeJson(context.io, { command: `illustrate ${command}`, ...result });

  const program = new Command('illustrate')
    .description('共有ドライブのEngineering以下のHTMLを配信するmachine service')
    .showHelpAfterError()
    .exitOverride();

  program
    .command('configure')
    .description('初回のみ：共有ドライブのEngineeringとportを設定する')
    .option('--engineering-root <path>', 'Shared drives/Sapilio/Engineering')
    .option('--confirm', '実行する', false)
    .action((options: Options) => {
      requireConfirmation(options, 'illustrate configure');
      output(
        'configure',
        configureIllustrate({
          settings: settings(),
          engineeringRoot: path.resolve(
            context.cwd,
            requireOption(options, 'engineering-root', 'engineeringRoot'),
          ),
        }),
      );
    });

  program
    .command('install')
    .description('この版のruntimeを登録する（常駐serverは切り替えない）')
    .option('--confirm', '実行する', false)
    .action((options: Options) => {
      requireConfirmation(options, 'illustrate install');
      output(
        'install',
        installIllustrateRuntime({
          settings: settings(),
        }),
      );
    });

  program
    .command('resolve')
    .description('issue・projectのHTMLの、local file URLと、serverのURL（直URLとビューア）')
    .option('--id <id>', 'SOL-N・P-SOL-N')
    .option('--file <file>', '識別子のdirectoryからの相対path（.html）')
    .option('--external', 'tunnel越しのURLも返す', false)
    .action((options: Options) => {
      const state = settings();
      const resolved = resolveIllustrateFile({
        settings: state,
        id: requireOption(options, 'id'),
        file: requireOption(options, 'file'),
      });
      output('resolve', {
        ...resolved,
        ...(options.external === true
          ? {
              externalUrl: illustrateExternalUrl(state, resolved.route),
              externalViewerUrl: illustrateExternalViewerUrl(state, resolved.viewerHash),
            }
          : {}),
      });
    });

  program
    .command('ensure-running')
    .description('serverが落ちている時だけ起動する')
    .option('--confirm', '実行する', false)
    .action(async (options: Options) => {
      requireConfirmation(options, 'illustrate ensure-running');
      output('ensure-running', await ensureIllustrateRunning({ settings: settings() }));
    });

  program
    .command('status')
    .description('serverの状態と設定')
    .action(async () => {
      output('status', await illustrateStatus(settings()));
    });

  program
    .command('publish')
    .description('外部公開：Illustrateのtunnelを起こす（動いていれば使い回す）')
    .action(async () => {
      output('publish', await publishIllustrate({ settings: settings() }, context.ngrok()));
    });

  program
    .command('unpublish')
    .description('外部公開を止める：Illustrateのtunnelを止める（公開していなければ何もしない）')
    .action(async () => {
      output('unpublish', await unpublishIllustrate({ settings: settings() }, context.ngrok()));
    });

  program
    .command('stop-maintenance')
    .description('メンテナンス：記録したserverを止める')
    .option('--confirm', '実行する', false)
    .action(async (options: Options) => {
      requireConfirmation(options, 'illustrate stop-maintenance');
      output('stop-maintenance', await stopIllustrateMaintenance({ settings: settings() }));
    });

  program
    .command('upgrade-maintenance')
    .description('メンテナンス：新しいruntimeを動作確認してから常駐serverを切り替える')
    .option('--confirm', '実行する', false)
    .action(async (options: Options) => {
      requireConfirmation(options, 'illustrate upgrade-maintenance');
      output(
        'upgrade-maintenance',
        await upgradeIllustrateRuntime({
          settings: settings(),
        }),
      );
    });

  return program;
}

export async function runCli(
  argv: readonly string[],
  context: IllustrateContext = createContext(),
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
