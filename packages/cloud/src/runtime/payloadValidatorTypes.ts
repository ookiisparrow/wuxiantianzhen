import type { CloudActionInput, SharedCloudActionName } from "@wxtz/shared";

export type PayloadFieldKind = "string" | "number" | "boolean" | "object" | "array";

export type ExplicitReqKeys<T> = string extends keyof T ? never : keyof T & string;

type NonNullishField<V> = Exclude<V, undefined | null>;

type SingleFieldKind<U> = U extends string
  ? "string"
  : U extends number
    ? "number"
    : U extends boolean
      ? "boolean"
      : U extends readonly unknown[]
        ? "array"
        : U extends object
          ? "object"
          : never;

export type ExpectedFieldKind<V> = [NonNullishField<V>] extends [never]
  ? never
  : SingleFieldKind<NonNullishField<V>>;

export type RequiredKeys<T extends object> = {
  [K in ExplicitReqKeys<T>]: Record<never, never> extends Pick<T, K> ? never : K;
}[ExplicitReqKeys<T>];

export type NullableKeys<T extends object> = {
  [K in ExplicitReqKeys<T>]: [T[K]] extends [never]
    ? never
    : null extends T[K]
      ? K
      : never;
}[ExplicitReqKeys<T>];

export type PayloadFieldsSpec<T extends object> = {
  readonly [K in ExplicitReqKeys<T>]: ExpectedFieldKind<T[K]>;
};

export type MapValueSpec =
  | PayloadFieldKind
  | { readonly kind: "map"; readonly valueSpec: MapValueSpec };

export interface NestedObjectPayloadSpec {
  readonly fields: Readonly<Record<string, PayloadFieldKind>>;
  readonly required?: readonly string[];
  readonly nullable?: readonly string[];
  readonly enums?: Readonly<Record<string, readonly string[]>>;
  readonly nestedObjects?: Readonly<Record<string, NestedObjectPayloadSpec>>;
  readonly arrayItems?: Readonly<Record<string, NestedArrayItemSpec>>;
  readonly mapValues?: Readonly<Record<string, MapValueSpec>>;
}

export type NestedArrayItemSpec =
  | { readonly kind: Exclude<PayloadFieldKind, "object" | "array">; readonly enumValues?: readonly string[] }
  | { readonly kind: "object"; readonly objectSpec: NestedObjectPayloadSpec }
  | { readonly kind: "array"; readonly itemSpec: NestedArrayItemSpec };

type RequiredPermutations<U extends string, D extends readonly 0[] = [], K extends string = U> = [U] extends [never]
  ? readonly []
  : D["length"] extends 6
    ? readonly [U, ...U[]]
    : K extends U
      ? readonly [K, ...RequiredPermutations<Exclude<U, K>, readonly [0, ...D]>]
      : never;

type RequiredClause<T extends object> = [RequiredKeys<T>] extends [never]
  ? { readonly required?: readonly never[] }
  : { readonly required: RequiredPermutations<RequiredKeys<T>> };

type IsRecordMapValue<V> = [NonNullishField<V>] extends [never]
  ? false
  : NonNullishField<V> extends readonly unknown[]
    ? false
    : NonNullishField<V> extends object
      ? string extends keyof NonNullishField<V>
        ? unknown extends NonNullishField<V>[string]
          ? false
          : true
        : false
      : false;

export type MapValueKeys<T extends object> = {
  [K in ExplicitReqKeys<T>]: IsRecordMapValue<T[K]> extends true ? K : never;
}[ExplicitReqKeys<T>];

type MapValuesClause<T extends object> = [MapValueKeys<T>] extends [never]
  ? {
      readonly mapValues?: {
        readonly [K in ExplicitReqKeys<T>]?: MapValueSpec;
      };
    }
  : {
      readonly mapValues: {
        readonly [K in MapValueKeys<T>]: MapValueSpec;
      } & {
        readonly [K in Exclude<ExplicitReqKeys<T>, MapValueKeys<T>>]?: MapValueSpec;
      };
    };

export type PayloadUpcastFn = (raw: Record<string, unknown>, clientEpoch: number) => Record<string, unknown>;

export type ActionPayloadSpec<T extends object = object> = {
  readonly fields: PayloadFieldsSpec<T>;
  readonly nullable?: readonly NullableKeys<T>[];
  readonly deprecatedFields?: readonly string[];
  readonly upcast?: PayloadUpcastFn;
  readonly enums?: {
    readonly [K in ExplicitReqKeys<T>]?: readonly (NonNullable<T[K]> & string)[];
  };
  readonly nestedObjects?: {
    readonly [K in ExplicitReqKeys<T>]?: NestedObjectPayloadSpec;
  };
  readonly arrayItems?: {
    readonly [K in ExplicitReqKeys<T>]?: NestedArrayItemSpec;
  };
} & RequiredClause<T> & MapValuesClause<T>;

export type ActionPayloadRegistry = {
  readonly [A in SharedCloudActionName]: ActionPayloadSpec<CloudActionInput<A>>;
};
