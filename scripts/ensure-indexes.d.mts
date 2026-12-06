export function validateIndexSpec(): {
  ok: boolean;
  collectionCount: number;
  totalIndexes: number;
};

export function applyIndexesToCloudBase(opts: {
  envId: string;
  tcbBin?: string;
  includeSparseUnique?: boolean;
}): {
  ok: boolean;
  envId: string;
  collectionCount: number;
  totalIndexes: number;
  createdTables: number;
  existingTables: number;
  createdIndexes: number;
  existingIndexes: number;
};
