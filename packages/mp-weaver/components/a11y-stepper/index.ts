Component<{
  idx: number;
  itemLabel: string;
  qty: number;
  disabledPlus: boolean;
  disabledMinus: boolean;
}>({
  options: {
    virtualHost: true,
    styleIsolation: "apply-shared",
  },
  properties: {
    idx: { type: Number, value: 0 },
    itemLabel: { type: String, value: "" },
    qty: { type: Number, value: 0 },
    disabledPlus: { type: Boolean, value: false },
    disabledMinus: { type: Boolean, value: false },
  },
  methods: {
    onMinus() {
      if (this.properties.disabledMinus) return;
      this.triggerEvent("adjust", { idx: this.properties.idx, delta: -1 });
    },
    onPlus() {
      if (this.properties.disabledPlus) return;
      this.triggerEvent("adjust", { idx: this.properties.idx, delta: 1 });
    },
  },
});
