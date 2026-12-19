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

export interface NestedObjectPayloadSpec {
  readonly fields: Readonly<Record<string, PayloadFieldKind>>;
  readonly required?: readonly string[];
  readonly nullable?: readonly string[];
  readonly enums?: Readonly<Record<string, readonly string[]>>;
  readonly nestedObjects?: Readonly<Record<string, NestedObjectPayloadSpec>>;
  readonly arrayItems?: Readonly<Record<string, NestedArrayItemSpec>>;
}

export type NestedArrayItemSpec =
  | { readonly kind: Exclude<PayloadFieldKind, "object" | "array">; readonly enumValues?: readonly string[] }
  | { readonly kind: "object"; readonly objectSpec: NestedObjectPayloadSpec }
  | { readonly kind: "array"; readonly itemSpec: NestedArrayItemSpec };

type RequiredClause<T extends object> = [RequiredKeys<T>] extends [never]
  ? { readonly required?: readonly never[] }
  : { readonly required: readonly [RequiredKeys<T>, ...RequiredKeys<T>[]] };

export type ActionPayloadSpec<T extends object = object> = {
  readonly fields: PayloadFieldsSpec<T>;
  readonly nullable?: readonly NullableKeys<T>[];
  readonly enums?: {
    readonly [K in ExplicitReqKeys<T>]?: readonly (NonNullable<T[K]> & string)[];
  };
  readonly nestedObjects?: {
    readonly [K in ExplicitReqKeys<T>]?: NestedObjectPayloadSpec;
  };
  readonly arrayItems?: {
    readonly [K in ExplicitReqKeys<T>]?: NestedArrayItemSpec;
  };
} & RequiredClause<T>;

export type ActionPayloadRegistry = {
  readonly [A in SharedCloudActionName]: ActionPayloadSpec<CloudActionInput<A>>;
};
