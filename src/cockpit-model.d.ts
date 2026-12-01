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
}
export const COCKPIT_BASE: string;
export function resolveSource(source: unknown): Resolved | null;
export function idFromFileName(fileName: string): string;
export function parseDecision(source: string, fileName: string): ParseResult;
export function signatureOf(manifest: Manifest | null | undefined): string;
export function groupByOwner(cards: Card[]): { owner: string; cards: Card[] }[];
export function waitingLabel(since: number | undefined, now: number): string;
