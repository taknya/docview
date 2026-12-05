export interface Entry {
  id: string;
  file: string;
  mtime: number;
  title?: string;
  issueTitle?: string;
  kind?: 'doc';
  refs?: string[];
}
export function configureIds(ids: { issuePrefix?: string; linear?: boolean }): void;
export function entryKey(entry: Entry): string;
export function routeFor(entry: Entry): string;
export function hashFor(entry: Entry): string;
export function keyFromHash(hash: string): string | null;
export function findEntry(entries: readonly Entry[], key: string | null): Entry | null;
export function latestEntry(entries: readonly Entry[]): Entry | null;
export function refsOf(entry: Entry): string[];
export function titleOf(entry: Entry): string;
export function linearUrl(ref: string): string | null;
export function searchEntries(entries: readonly Entry[], query: string): Entry[];
export function stepIndex(length: number, current: number, delta: number): number;
export function isUnread(entry: Entry, seen: Record<string, number>, baseline: number): boolean;
export function formatTime(mtime: number): string;
export function formatAgo(mtime: number, now?: number): string;
export function isExternalMediaDisconnected(payload: unknown): boolean;
export function isDocId(id: string): boolean;
