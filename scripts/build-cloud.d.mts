export interface BuildCloudArtifactOptions {
  outDir?: string;
  entryFile?: string;
  maxColdStartMs?: number;
}

export interface CloudBundleDirBreakdownItem {
  dir: string;
  bytes: number;
  kb: number;
}

export const CLOUD_BUNDLE_BLACKLIST_PATTERNS: readonly RegExp[];
export const CLOUD_ARTIFACT_BLACKLIST_FILENAMES: readonly RegExp[];
export const EXPECTED_ROUTE_CHUNK_NAMES: readonly string[];
export const CLOUD_BUNDLE_HARD_CAP_BYTES: number;

export function buildCloudArtifact(opts?: BuildCloudArtifactOptions): {
  ok: boolean;
  outDir: string;
  collections: number;
  totalBytes: number;
  totalKb: number;
  maxBytes: number;
  headroomBytes: number;
  headroomKb: number;
  eagerColdStartBytes: number;
  glueBytes: number;
  coldStartMs: number;
  routeChunks: string[];
  prunedFiles: string[];
  dirBreakdown: CloudBundleDirBreakdownItem[];
};

export function assertNoBlacklistedBundleInputs(metafile: unknown, rootDir?: string): void;
export function assertNoUndeclaredBareImports(outDir: string, declaredDeps: Record<string, string>): void;
