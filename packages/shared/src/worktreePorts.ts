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
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x80) {
      hash = Math.imul(hash ^ code, FNV_PRIME);
    } else if (code < 0x800) {
      hash = Math.imul(hash ^ (0xc0 | (code >> 6)), FNV_PRIME);
      hash = Math.imul(hash ^ (0x80 | (code & 0x3f)), FNV_PRIME);
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
        hash = Math.imul(hash ^ (0xf0 | (cp >> 18)), FNV_PRIME);
        hash = Math.imul(hash ^ (0x80 | ((cp >> 12) & 0x3f)), FNV_PRIME);
        hash = Math.imul(hash ^ (0x80 | ((cp >> 6) & 0x3f)), FNV_PRIME);
        hash = Math.imul(hash ^ (0x80 | (cp & 0x3f)), FNV_PRIME);
      } else {
        hash = Math.imul(hash ^ 0xef, FNV_PRIME);
        hash = Math.imul(hash ^ 0xbf, FNV_PRIME);
        hash = Math.imul(hash ^ 0xbd, FNV_PRIME);
      }
    } else {
      hash = Math.imul(hash ^ (0xe0 | (code >> 12)), FNV_PRIME);
      hash = Math.imul(hash ^ (0x80 | ((code >> 6) & 0x3f)), FNV_PRIME);
      hash = Math.imul(hash ^ (0x80 | (code & 0x3f)), FNV_PRIME);
    }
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
