export const FAKE_ADMIN_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";

export const jsonResp = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => data, text: async () => JSON.stringify(data) }) as Response;

export function createMockDom(ids: readonly string[] = []) {
  const els = new Map<string, any>();
  const makeEl = (id: string, extra: Record<string, any> = {}) => {
    const attrs = new Map<string, string>();
    const cls = new Set<string>();
    const listeners = new Map<string, Array<(...args: any[]) => void>>();
    const el: any = {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      checked: false,
      disabled: false,
      readOnly: false,
      open: false,
      hidden: false,
      style: {},
      dataset: {},
      className: "",
      tagName: "DIV",
      type: "",
      title: "",
      focused: false,
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      hasAttribute(k: string) { return attrs.has(k); },
      getAttributeNames() { return [...attrs.keys()]; },
      addEventListener(ev: string, fn: (...args: any[]) => void) {
        const list = listeners.get(ev) || [];
        list.push(fn);
        listeners.set(ev, list);
      },
      classList: {
        add: (c: string) => cls.add(c),
        remove: (c: string) => cls.delete(c),
        contains: (c: string) => cls.has(c),
        toggle: (c: string, f?: boolean) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)),
      },
      contains: () => false,
      focus() { this.focused = true; },
      showModal() { this.open = true; },
      close() {
        this.open = false;
        for (const fn of listeners.get("close") || []) fn();
      },
      remove: () => els.delete(id),
      closest: () => null,
      querySelector: () => null,
      ...extra,
    };
    els.set(id, el);
    return el;
  };
  for (const id of ids) makeEl(id);
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = {
    body: { classList: { toggle() {}, add() {}, remove() {} } },
    getElementById: (id: string) => els.get(id) ?? null,
    contains: () => false,
    activeElement: null,
  };
  return {
    els,
    makeEl,
    restore() { (globalThis as any).document = prevDoc; },
  };
}

export function makeClickEvent(opts: { id?: string; attrs?: Record<string, string> }) {
  const attrs = new Map<string, string>(Object.entries(opts.attrs || {}));
  const btn: any = {
    id: opts.id || "",
    disabled: false,
    dataset: {},
    textContent: "",
    hasAttribute: (k: string) => attrs.has(k),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    getAttributeNames: () => [...attrs.keys()],
    closest: (sel: string) => (sel.includes("button") ? btn : null),
  };
  return { target: btn };
}
