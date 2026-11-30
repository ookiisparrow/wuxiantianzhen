import type http from "node:http";

export function collectLanIps(): string[];
export function renderHtmlPreviewIndex(repoRoot: string, port: number): string;
export function handleHtmlPreviewRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: { repoRoot: string; port: number; indexPaths?: string[] },
): boolean;
