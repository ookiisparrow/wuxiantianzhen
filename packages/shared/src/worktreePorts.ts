export interface WorktreeBasePorts {
  readonly devPort: number;
  readonly workstationPort: number;
  readonly previewPort: number;
}

export interface WorktreePortSet extends WorktreeBasePorts {
  readonly slot: number;
}

export const MAIN_WORKTREE_PORTS: WorktreeBasePorts = Object.freeze({
  devPort: 3880,
  workstationPort: 3881,
  previewPort: 3890,
});

export const LINKED_WORKTREE_SLOT_COUNT = 400;
export const LINKED_WORKTREE_BASE_PORT = 14000;
export const LINKED_WORKTREE_PORT_STRIDE = 10;

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function fnv1a32(input: string): number {
  const bytes = new TextEncoder().encode(input);
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < bytes.length; i++) {
    hash = Math.imul(hash ^ bytes[i]!, FNV_PRIME);
  }
  return hash >>> 0;
}

function normalizeWorktreeKey(canonicalRootPath: string): string {
  const raw = String(canonicalRootPath ?? "");
  if (raw.length <= 1) return raw;
  return raw.replace(/([^/\\])[/\\]+$/, "$1");
}

export function deriveWorktreePorts(
  canonicalRootPath: string,
  isLinkedWorktree: boolean,
): WorktreePortSet {
  if (!isLinkedWorktree) {
    return { slot: 0, ...MAIN_WORKTREE_PORTS };
  }
  const slot = (fnv1a32(normalizeWorktreeKey(canonicalRootPath)) % LINKED_WORKTREE_SLOT_COUNT) + 1;
  const base = LINKED_WORKTREE_BASE_PORT + slot * LINKED_WORKTREE_PORT_STRIDE;
  return {
    slot,
    devPort: base,
    workstationPort: base + 1,
    previewPort: base + 2,
  };
}
