declare const SAFE_HTML_BRAND: unique symbol;

export interface SafeHtml {
  readonly [SAFE_HTML_BRAND]: true;
  readonly raw: string;
  toString(): string;
}

export type HtmlInterpolant =
  | SafeHtml
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<HtmlInterpolant>;

export interface InnerHtmlSink {
  innerHTML: string;
}

export interface OuterHtmlSink {
  outerHTML: string;
}

export function escHtml(s: unknown): string;
export function isSafeHtml(value: unknown): value is SafeHtml;
export function html(strings: TemplateStringsArray, ...values: HtmlInterpolant[]): SafeHtml;
export function renderSafeHtml(markup: SafeHtml): string;
export function setHtml(el: InnerHtmlSink | null | undefined, markup: SafeHtml): void;
export function setOuterHtml(el: OuterHtmlSink | null | undefined, markup: SafeHtml): void;

export type NonDomTarget<T extends object> = T extends Node ? never : T;
export function setDictEntry<V>(target: Record<string, V>, key: string, value: V): void;
export function setDictEntry<V>(target: V[], key: number, value: V): void;
export function setDictEntry<T extends object, K extends keyof T>(
  target: NonDomTarget<T>,
  key: K,
  value: T[K],
): void;
