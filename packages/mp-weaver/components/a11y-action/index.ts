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
  secondaryKey: string;
  secondaryValue: string;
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
    secondaryKey: { type: String, value: "" },
    secondaryValue: { type: String, value: "" },
  },
  methods: {
    onTap() {
      if (this.properties.disabled || this.properties.ariaDisabled) return;
      this.triggerEvent("action", {
        value: this.properties.value,
        extra: this.properties.extra,
        meta: this.properties.meta,
        flag: this.properties.flag,
        secondaryKey: this.properties.secondaryKey,
        secondaryValue: this.properties.secondaryValue,
      });
    },
  },
});
