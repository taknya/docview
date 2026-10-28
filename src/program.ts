// `bin/illustrate`の命令の木。共有ドライブのHTMLを配信するmachine serviceの設定・runtime・起動・外部公開と、
// URLの解決。testはbuildProgramで木を組み、`IllustrateContext`を差し替えて外部commandとngrokを偽物にする。

import path from 'node:path';

import {
  type CliIo,
  COMMAND_EXIT,
  createNgrok,
  defaultRunner,
  inspectGitIdentity,
  LocalState,
  type Ngrok,
  processIo,
  type Runner,
  UsageError,
  writeJson,
} from '@sapilio/dev';
import { Command, CommanderError } from 'commander';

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
  const localState = () => LocalState.fromEnvironment(context.env);
  // runtimeはcwdのcheckoutのsource treeから入れる
  const sourceRoot = () => inspectGitIdentity(context.cwd, context.runner).worktreeRoot;
  const output = (command: string, result: object) =>
    writeJson(context.io, { command: `illustrate ${command}`, ...result });

  const program = new Command('bin/illustrate')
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
          localState: localState(),
          engineeringRoot: path.resolve(
            context.cwd,
            requireOption(options, 'engineering-root', 'engineeringRoot'),
          ),
        }),
      );
    });

  program
    .command('install')
    .description('runtime-server.tsなどを編集した後、今のsource treeをruntimeとして登録する')
    .option('--confirm', '実行する', false)
    .option('--sha <sha>', 'source treeのSHA（省略するとgitから読む）')
    .action((options: Options) => {
      requireConfirmation(options, 'illustrate install');
      output(
        'install',
        installIllustrateRuntime({
          localState: localState(),
          sourceRoot: sourceRoot(),
          sha: options.sha as string | undefined,
          runner: context.runner,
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
      const state = localState();
      const resolved = resolveIllustrateFile({
        localState: state,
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
      output('ensure-running', await ensureIllustrateRunning({ localState: localState() }));
    });

  program
    .command('status')
    .description('serverの状態と設定')
    .action(async () => {
      output('status', await illustrateStatus(localState()));
    });

  program
    .command('publish')
    .description('外部公開：Illustrateのtunnelを起こす（動いていれば使い回す）')
    .action(async () => {
      output('publish', await publishIllustrate({ localState: localState() }, context.ngrok()));
    });

  program
    .command('unpublish')
    .description('外部公開を止める：Illustrateのtunnelを止める（公開していなければ何もしない）')
    .action(async () => {
      output('unpublish', await unpublishIllustrate({ localState: localState() }, context.ngrok()));
    });

  program
    .command('stop-maintenance')
    .description('メンテナンス：記録したserverを止める')
    .option('--confirm', '実行する', false)
    .action(async (options: Options) => {
      requireConfirmation(options, 'illustrate stop-maintenance');
      output('stop-maintenance', await stopIllustrateMaintenance({ localState: localState() }));
    });

  program
    .command('upgrade-maintenance')
    .description('メンテナンス：新しいruntimeを動作確認してから常駐serverを切り替える')
    .option('--confirm', '実行する', false)
    .option('--sha <sha>', 'source treeのSHA（省略するとgitから読む）')
    .action(async (options: Options) => {
      requireConfirmation(options, 'illustrate upgrade-maintenance');
      output(
        'upgrade-maintenance',
        await upgradeIllustrateRuntime({
          localState: localState(),
          sourceRoot: sourceRoot(),
          sha: options.sha as string | undefined,
          runner: context.runner,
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
