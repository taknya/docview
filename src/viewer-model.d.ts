export interface Entry {
  id: string;
  file: string;
  mtime: number;
  title?: string;
  issueTitle?: string;
}
export interface Group {
  id: string;
  latest: number;
  title?: string;
  files: Entry[];
}
export function entryKey(entry: Entry): string;
export function routeFor(entry: Entry): string;
export function hashFor(entry: Entry): string;
export function keyFromHash(hash: string): string | null;
export function latestEntry(entries: readonly Entry[]): Entry | null;
export function detectArrival(entries: readonly Entry[], seenMtime: number): Entry | null;
export function groupEntries(
  entries: readonly Entry[],
  options: { query?: string; sortBy: 'time' | 'id'; desc: boolean },
): Group[];
export function stepKey(keys: readonly string[], current: string | null, delta: number): string | null;
export function formatTime(mtime: number): string;
export function configureIds(ids: { issuePrefix?: string; projectPrefix?: string }): void;
export function shortId(id: string): string;
export function formatAgo(mtime: number, now?: number): string;
export function isUpdated(entry: Entry, seen: Record<string, number>, baseline: number): boolean;
export function isExternalMediaDisconnected(payload: unknown): boolean;
