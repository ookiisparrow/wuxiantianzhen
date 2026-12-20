export interface WorktreeBasePorts {
  readonly devPort: number;
  readonly workstationPort: number;
  readonly previewPort: number;
}

export interface WorktreePortSet extends WorktreeBasePorts {
  readonly slot: number;
}

export interface WorktreeEnvOverrides {
  devPort?: number;
  workstationPort?: number;
  previewPort?: number;
  dataDir?: string;
  statePath?: string;
}

export interface ResolvedWorktreeEnv {
  repoRoot: string;
  isLinkedWorktree: boolean;
  slot: number;
  devPort: number;
  workstationPort: number;
  previewPort: number;
  dataDir: string;
  workstationStatePath: string;
}

export interface WorktreeEnvManifestMeta extends Record<string, unknown> {
  repoRoot?: string;
  isLinkedWorktree?: boolean;
  slot?: number;
  devPort?: number;
  workstationPort?: number;
  previewPort?: number;
  dataDir?: string;
  workstationStatePath?: string;
  service?: string;
  pid?: number;
  port?: number;
}

export interface ActiveWorktreePidHolder {
  pid: number;
  file: string;
  path: string;
}

export const MAIN_WORKTREE_PORTS: WorktreeBasePorts;

export function deriveWorktreePorts(
  canonicalRootPath: string,
  isLinkedWorktree: boolean,
): WorktreePortSet;
export function isPidAlive(pid: number): boolean;
export function isLinkedGitWorktree(repoRoot: string): boolean;
export function resolveWorktreeEnv(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
  overrides?: WorktreeEnvOverrides,
): ResolvedWorktreeEnv;
export function writeWorktreeEnvManifest(
  dataDir: string,
  meta?: WorktreeEnvManifestMeta,
): { manifestPath: string; manifest: Record<string, unknown> };
export function inspectWorktreeActivePids(
  worktreePath: string,
  isPidAliveFn?: (pid: number) => boolean,
): ActiveWorktreePidHolder[];
