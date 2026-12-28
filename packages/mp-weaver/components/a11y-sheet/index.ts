Component<{
  open: boolean;
  variant: "sheet" | "popover";
  label: string;
  maskClass: string;
  boxClass: string;
  dismissLabel: string;
}>({
  options: {
    virtualHost: true,
    styleIsolation: "apply-shared",
  },
  properties: {
    open: { type: Boolean, value: false },
    variant: { type: String, value: "sheet" },
    label: { type: String, value: "" },
    maskClass: { type: String, value: "" },
    boxClass: { type: String, value: "" },
    dismissLabel: { type: String, value: "关闭弹窗" },
  },
  methods: {
    onDismiss() {
      this.triggerEvent("close", {});
    },
  },
});
