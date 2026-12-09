import type fs from "node:fs";
import type http from "node:http";

export interface LanIpCollection {
  primary: string | null;
  wifi: string[];
  vpn: string[];
  other: string[];
}

export interface SafeFileMatch {
  filePath: string;
  stat: fs.Stats;
}

export const MIME_MAP: Record<string, string>;

export function collectLanIps(): LanIpCollection;
export function escapeHtml(text: string): string;
export function writeFileAtomic(filePath: string, content: string, opts?: { mode?: number }): void;
export function readRequestBody(req: http.IncomingMessage, maxBytes?: number): Promise<string>;
export function resolveSafeFile(
  rootDir: string,
  relPath: string,
  opts?: { htmlFallback?: boolean; indexFallback?: boolean },
): SafeFileMatch | null;
export function sendStaticFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  precomputedStat?: fs.Stats,
): boolean;
export function renderHtmlPreviewIndex(repoRoot: string, port: number): string;
export function handleHtmlPreviewRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: { repoRoot: string; port: number; indexPaths?: string[] },
): boolean;
