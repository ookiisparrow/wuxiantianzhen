// Temporary canary: Set.prototype.union exists in Node 22.23.1 (build:cloud passes),
// but does NOT exist in Node 20.19 (CloudBase prod runtime -> smoke:cloud catches it).
export const CANARY_NODE20_TRAP = (
  new Set([1]) as Set<number> & { union(other: Set<number>): Set<number> }
).union(new Set([2])).size;
