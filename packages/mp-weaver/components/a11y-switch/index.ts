Component<{
  checked: boolean;
  label: string;
  disabled: boolean;
}>({
  options: {
    virtualHost: true,
    styleIsolation: "apply-shared",
  },
  properties: {
    checked: { type: Boolean, value: false },
    label: { type: String, value: "" },
    disabled: { type: Boolean, value: false },
  },
  methods: {
    onToggle() {
      if (this.properties.disabled) return;
      this.triggerEvent("change", { checked: !this.properties.checked });
    },
  },
});
