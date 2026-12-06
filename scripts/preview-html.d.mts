import type http from "node:http";

export interface LanIpCollection {
  primary: string | null;
  wifi: string[];
  vpn: string[];
  other: string[];
}

export function collectLanIps(): LanIpCollection;
export function renderHtmlPreviewIndex(repoRoot: string, port: number): string;
export function handleHtmlPreviewRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: { repoRoot: string; port: number; indexPaths?: string[] },
): boolean;
