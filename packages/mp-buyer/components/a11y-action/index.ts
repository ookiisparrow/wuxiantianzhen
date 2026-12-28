Component<{
  className: string;
  label: string;
  disabled: boolean;
  ariaDisabled: boolean;
  inline: boolean;
  value: string;
  extra: string;
  meta: string;
  flag: boolean;
}>({
  options: {
    virtualHost: true,
    styleIsolation: "apply-shared",
  },
  properties: {
    className: { type: String, value: "" },
    label: { type: String, value: "" },
    disabled: { type: Boolean, value: false },
    ariaDisabled: { type: Boolean, value: false },
    inline: { type: Boolean, value: false },
    value: { type: String, value: "" },
    extra: { type: String, value: "" },
    meta: { type: String, value: "" },
    flag: { type: Boolean, value: false },
  },
  methods: {
    onTap() {
      if (this.properties.disabled || this.properties.ariaDisabled) return;
      this.triggerEvent("action", {
        value: this.properties.value,
        extra: this.properties.extra,
        meta: this.properties.meta,
        flag: this.properties.flag,
      });
    },
  },
});
