Component<{
  mode: "radio" | "checkbox";
  checked: boolean;
  label: string;
  value: string;
  extra: string;
  className: string;
  disabled: boolean;
}>({
  options: {
    virtualHost: true,
    styleIsolation: "apply-shared",
  },
  properties: {
    mode: { type: String, value: "radio" },
    checked: { type: Boolean, value: false },
    label: { type: String, value: "" },
    value: { type: String, value: "" },
    extra: { type: String, value: "" },
    className: { type: String, value: "" },
    disabled: { type: Boolean, value: false },
  },
  methods: {
    onSelect() {
      if (this.properties.disabled) return;
      this.triggerEvent("select", {
        value: this.properties.value,
        extra: this.properties.extra,
        checked: !this.properties.checked,
      });
    },
  },
});
