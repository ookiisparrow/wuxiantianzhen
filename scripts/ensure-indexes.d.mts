import type { CLOUD_INDEX_SPEC as SharedCloudIndexSpec, CloudIndexDef } from "@wxtz/shared";

export declare const CLOUD_INDEX_SPEC: typeof SharedCloudIndexSpec;
export declare const CLOUDBASE_MAX_CUSTOM_INDEXES_PER_COLLECTION: number;

export function validateIndexSpec(
  specMap?: Readonly<Record<string, readonly CloudIndexDef[]>>,
): {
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
  droppedIndexes: number;
  droppedSupersededIndexes: string[];
  degradedSparseUniqueIndexes: string[];
};
