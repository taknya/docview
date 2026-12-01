export type Risk = 'low' | 'mid' | 'high';
export interface Resolved {
  kind: 'image' | 'svg' | 'html';
  url: string;
}
export interface CardOption {
  n: number;
  name: string;
  desc?: string;
  cost?: string;
  time?: string;
  risk?: Risk;
  effort?: number;
  pros: string[];
  cons: string[];
  image?: Resolved;
}
export interface SeeEntry {
  name: string;
  kind: 'image' | 'svg' | 'html';
  url: string;
  tag?: string;
  thumb?: Resolved;
}
export interface Card {
  id: string;
  file: string;
  item: number;
  owner: string;
  issue?: { no: string; title?: string; url?: string };
  ask: string;
  context: string[];
  ifUndecided?: string;
  since?: number;
  see: SeeEntry[];
  changes: string[];
  options: CardOption[];
  recommend?: { option: number; why?: string };
  links: { label: string; href: string }[];
}
export type ParseResult = { ok: true; card: Card } | { ok: false; error: string; file: string };
export interface Manifest {
  files: { name: string; size: number; mtimeMs: number }[];
  assets?: Record<string, AssetTimes> | null;
}
export const COCKPIT_BASE: string;
export function resolveSource(source: unknown): Resolved | null;
export function idFromFileName(fileName: string): string;
export function parseDecision(source: string, fileName: string): ParseResult;
export function signatureOf(manifest: Manifest | null | undefined): string;
export function itemLabel(card: Pick<Card, 'owner' | 'item'>): string;
export function groupByOwner(cards: Card[]): { owner: string; cards: Card[] }[];
export function waitingLabel(since: number | undefined, now: number): string;
export type AssetTimes = Record<string, number | null>;
export interface SeenSnapshot {
  fp: string;
  a: AssetTimes | null;
}
export function contentFingerprint(card: Card): string;
export function seenSnapshot(card: Card, assets: AssetTimes | null | undefined): SeenSnapshot;
export function compareSeen(
  seen: SeenSnapshot | null | undefined,
  current: SeenSnapshot,
): { content: boolean; assets: string[] } | null;
export const TAB_BASE_TITLE: string;
export function tabTitle(counts: { waiting: number; updated: number }, base?: string): string;
export function tabIconSvg(dot: boolean): string;
export function tabIconHref(dot: boolean): string;
export interface NoticeItem {
  id: string;
  key: string;
  title: string;
  body: string;
}
export function planNotices(
  items: NoticeItem[],
  notified: Record<string, string>,
  env: { hidden: boolean; granted: boolean; first: boolean },
): {
  fire: { id: string; title: string; body: string; tag: string }[];
  notified: Record<string, string>;
};
