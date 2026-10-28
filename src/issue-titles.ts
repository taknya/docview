// issueのタイトルを、Linearから読み取りだけで取って覚える。runtime-server.tsと一緒にcopyされ、
// 単独で動く（ほかのmoduleをimportしない）。
//
// 取れないとき（keyが無い・通信失敗・Linearに無いissue）は、タイトルを返さない。呼び出し側は番号だけで動き続ける。
// keyは、serverの環境にあればその場で使い、無ければ`ILLUSTRATE_SECRET_RUN`（bin/secret-run）の下で
// このfileを子processとして動かして取る（keyはその子processの中にだけある）。

import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ISSUE_PATTERN = /^SOL-(\d+)$/;
const LINEAR_API_URL = 'https://api.linear.app/graphql';
const BATCH_SIZE = 100;
const REQUEST_TIMEOUT_MS = 15_000;
const CHILD_TIMEOUT_MS = 60_000;
/** 取れたタイトルを取り直す間隔 */
const TTL_MS = 10 * 60 * 1000;
/** 取れなかったあと、次に取りに行くまでの間隔 */
const RETRY_MS = 60 * 1000;

export type TitleSource = (numbers: readonly number[]) => Promise<Map<number, string>>;

/** `SOL-1553`なら1553。projectなど、Linearのissueでないidはnull */
export function issueNumber(id: string): number | null {
  const match = ISSUE_PATTERN.exec(id);
  return match ? Number(match[1]) : null;
}

export function createIssueTitles({
  source,
  now = Date.now,
  ttlMs = TTL_MS,
  retryMs = RETRY_MS,
}: {
  source: TitleSource;
  now?: () => number;
  ttlMs?: number;
  retryMs?: number;
}): {
  request(ids: readonly string[]): void;
  titleOf(id: string): string | undefined;
  settled(): Promise<void>;
} {
  const known = new Map<number, { title: string | undefined; fetchedAt: number }>();
  const failedAt = new Map<number, number>();
  const inFlight = new Set<number>();
  let running: Promise<void> = Promise.resolve();

  function due(number: number): boolean {
    if (inFlight.has(number)) return false;
    const failed = failedAt.get(number);
    if (failed !== undefined && now() - failed < retryMs) return false;
    const cached = known.get(number);
    return !cached || now() - cached.fetchedAt >= ttlMs;
  }

  async function fetchBatch(numbers: number[]): Promise<void> {
    try {
      const titles = await source(numbers);
      for (const number of numbers) {
        known.set(number, { title: titles.get(number), fetchedAt: now() });
        failedAt.delete(number);
      }
    } catch {
      for (const number of numbers) failedAt.set(number, now());
    } finally {
      for (const number of numbers) inFlight.delete(number);
    }
  }

  return {
    request(ids) {
      const wanted = [
        ...new Set(ids.map(issueNumber).filter((number): number is number => number !== null)),
      ].filter(due);
      for (let start = 0; start < wanted.length; start += BATCH_SIZE) {
        const batch = wanted.slice(start, start + BATCH_SIZE);
        for (const number of batch) inFlight.add(number);
        running = running.then(() => fetchBatch(batch));
      }
    },
    titleOf(id) {
      const number = issueNumber(id);
      return number === null ? undefined : known.get(number)?.title;
    },
    settled() {
      return running;
    },
  };
}

/** Linearへ問い合わせる（読み取りだけ）。`numbers`は整数だけを渡す */
export async function fetchLinearTitles(
  numbers: readonly number[],
  { apiKey, url = LINEAR_API_URL }: { apiKey: string; url?: string },
): Promise<Map<number, string>> {
  const query = `query { issues(first: 250, filter: { team: { key: { eq: "SOL" } }, number: { in: [${numbers.join(',')}] } }) { nodes { number title } } }`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: apiKey },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Linear responded ${response.status}`);
  const body = (await response.json()) as {
    data?: { issues?: { nodes?: { number: number; title: string }[] } };
    errors?: unknown;
  };
  if (body.errors || !body.data?.issues?.nodes) throw new Error('Linear returned an error');
  return new Map(body.data.issues.nodes.map((node) => [node.number, node.title]));
}

/** serverの環境から、タイトルの取り方を決める。取れる手段が無ければnull */
export function linearTitleSource(env: NodeJS.ProcessEnv): TitleSource | null {
  const url = env.ILLUSTRATE_LINEAR_API_URL || undefined;
  if (env.LINEAR_API_KEY) {
    const apiKey = env.LINEAR_API_KEY;
    return (numbers) => fetchLinearTitles(numbers, { apiKey, url });
  }
  const secretRun = env.ILLUSTRATE_SECRET_RUN;
  if (!secretRun) return null;
  return (numbers) =>
    new Promise((resolve, reject) => {
      execFile(
        secretRun,
        ['--', process.execPath, fileURLToPath(import.meta.url), 'fetch', ...numbers.map(String)],
        {
          timeout: CHILD_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
          env: { ...env, ILLUSTRATE_SECRET_RUN: '' },
        },
        (error, stdout) => {
          if (error) return reject(error);
          try {
            const parsed = JSON.parse(stdout) as Record<string, string>;
            resolve(
              new Map(Object.entries(parsed).map(([number, title]) => [Number(number), title])),
            );
          } catch (parseError) {
            reject(parseError);
          }
        },
      );
    });
}

// `secret-run -- node issue-titles.ts fetch <番号...>`：keyを持つ子processとして、タイトルだけを標準出力へ返す
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'fetch' && process.env.LINEAR_API_KEY) {
    const numbers = process.argv.slice(3).map(Number).filter(Number.isSafeInteger);
    fetchLinearTitles(numbers, {
      apiKey: process.env.LINEAR_API_KEY,
      url: process.env.ILLUSTRATE_LINEAR_API_URL || undefined,
    }).then(
      (titles) => process.stdout.write(JSON.stringify(Object.fromEntries(titles))),
      () => process.exit(1),
    );
  } else {
    process.exit(64);
  }
}
