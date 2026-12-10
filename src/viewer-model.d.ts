export interface Entry {
  id: string;
  file: string;
  mtime: number;
  title?: string;
  issueTitle?: string;
  kind?: 'doc';
  refs?: string[];
  boxTitle?: string;
}
export function configureIds(ids: { issuePrefix?: string; linear?: boolean }): void;
export function entryKey(entry: Entry): string;
export function isMarkdown(entry: Entry): boolean;
export function routeFor(entry: Entry): string;
export function hashFor(entry: Entry): string;
export function keyFromHash(hash: string): string | null;
export function findEntry(entries: readonly Entry[], key: string | null): Entry | null;
export function latestEntry(entries: readonly Entry[]): Entry | null;
export function refsOf(entry: Entry): string[];
export function titleOf(entry: Entry): string;
export function linearUrl(ref: string): string | null;
export interface Box {
  id: string;
  kind: 'doc' | 'old';
  title: string;
  /** 資料の箱の行だけ：箱の題 */
  boxTitle?: string;
  refs: string[];
  mtime: number;
  files: Entry[];
}
export function boxesOf(entries: readonly Entry[]): Box[];
export interface Document {
  key: string;
  /** 最新の版 */
  entry: Entry;
  /** 版の新しい順（先頭が最新） */
  versions: Entry[];
}
export function siblingsOf(entries: readonly Entry[], entry: Entry | null): Document[];
export function versionLabel(entry: Entry): string;
export function refsFor(entries: readonly Entry[], entry: Entry): string[];
export function fileLabel(entry: Entry): string;
export function searchBoxes(boxes: readonly Box[], query: string, maxFiles?: number): { box: Box; files: Entry[] }[];
export function stepIndex(length: number, current: number, delta: number): number;
export function isUnread(entry: Entry, seen: Record<string, number>, baseline: number): boolean;
export function formatTime(mtime: number): string;
export function formatAgo(mtime: number, now?: number): string;
export function isExternalMediaDisconnected(payload: unknown): boolean;
export function isDocId(id: string): boolean;

export function escapeTarget(open: { palette: boolean; siblings: boolean; info: boolean }): 'palette' | 'siblings' | 'info' | null;
