import type { AdminContractMap } from "./adminContracts.ts";
import type { BuyerContractMap } from "./buyerContracts.ts";
import type { SharedCloudActionName, SystemWebhookCronContractMap } from "./metaContracts.ts";
import type { AuthContractMap, ReviewerContractMap, WeaverContractMap } from "./weaverContracts.ts";

export * from "./sharedContractTypes.ts";
export * from "./metaContracts.ts";
export * from "./weaverContracts.ts";
export * from "./buyerContracts.ts";
export * from "./adminContracts.ts";

export interface CloudContractMap
  extends AuthContractMap,
    WeaverContractMap,
    ReviewerContractMap,
    BuyerContractMap,
    AdminContractMap,
    SystemWebhookCronContractMap {}

export type CloudActionInput<A extends SharedCloudActionName> = CloudContractMap[A]["req"];
export type CloudActionOutput<A extends SharedCloudActionName> = CloudContractMap[A]["res"];
export type HasRequiredKeys<T> =
  true extends (T extends unknown ? (Record<never, never> extends T ? false : true) : never)
    ? true
    : false;
export type CloudCallArgs<A extends SharedCloudActionName> =
  HasRequiredKeys<CloudActionInput<A>> extends true
    ? [payload: CloudActionInput<A>]
    : [payload?: CloudActionInput<A>];
export type CloudCallWithOptsArgs<A extends SharedCloudActionName, Opts> =
  HasRequiredKeys<CloudActionInput<A>> extends true
    ? [payload: CloudActionInput<A>, opts?: Opts]
    : [payload?: CloudActionInput<A>, opts?: Opts];
