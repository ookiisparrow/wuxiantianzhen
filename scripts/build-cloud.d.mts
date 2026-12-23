export interface BuildCloudArtifactOptions {
  outDir?: string;
  maxColdStartMs?: number;
}

export interface CloudBundleDirBreakdownItem {
  dir: string;
  bytes: number;
  kb: number;
}

export function buildCloudArtifact(opts?: BuildCloudArtifactOptions): {
  ok: boolean;
  outDir: string;
  collections: number;
  totalBytes: number;
  totalKb: number;
  maxBytes: number;
  headroomBytes: number;
  headroomKb: number;
  coldStartMs: number;
  prunedFiles: string[];
  dirBreakdown: CloudBundleDirBreakdownItem[];
};

export function collectBarrelNamedImports(outDir: string, reachableFiles: Iterable<string>): Set<string> | null;
export function pruneUnreachableCloudModules(outDir: string, entryFile: string): string[];
export function assertNoUndeclaredBareImports(outDir: string, declaredDeps: Record<string, string>): void;
export function rewriteImports(jsCode: string, depthFromOutRoot: number): string;
