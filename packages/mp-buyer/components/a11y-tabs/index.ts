Component<{
  items: Array<{ key: string; label: string; count?: number }>;
  activeKey: string;
  label: string;
  containerClass: string;
  itemClass: string;
  activeClass: string;
  textClass: string;
  countClass: string;
}>({
  options: {
    virtualHost: true,
    styleIsolation: "apply-shared",
  },
  properties: {
    items: { type: Array, value: [] },
    activeKey: { type: String, value: "" },
    label: { type: String, value: "" },
    containerClass: { type: String, value: "" },
    itemClass: { type: String, value: "" },
    activeClass: { type: String, value: "" },
    textClass: { type: String, value: "" },
    countClass: { type: String, value: "" },
  },
  methods: {
    onSelectTab(e: WxEvent) {
      const key = String(e?.currentTarget?.dataset?.key || "");
      if (!key) return;
      this.triggerEvent("change", { key });
    },
  },
});
