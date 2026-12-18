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
export function trustedHtml(raw: string | SafeHtml): SafeHtml;
export function html(strings: TemplateStringsArray, ...values: HtmlInterpolant[]): SafeHtml;
export function renderSafeHtml(markup: SafeHtml): string;
export function setHtml(el: InnerHtmlSink | null | undefined, markup: SafeHtml): void;
export function setOuterHtml(el: OuterHtmlSink | null | undefined, markup: SafeHtml): void;
