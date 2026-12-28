type FormFieldMode = "input" | "textarea" | "region" | "status";
type FormFieldStatusTone = "error" | "ok";

interface FormFieldProps extends Record<string, unknown> {
  mode: FormFieldMode;
  controlId: string;
  field: string;
  label: string;
  ariaLabel: string;
  value: string;
  inputType: string;
  password: boolean;
  placeholder: string;
  maxlength: number;
  confirmType: string;
  disabled: boolean;
  regionValue: string[];
  regionDisplay: string;
  hint: string;
  reserveHintSpace: boolean;
  error: string;
  statusText: string;
  statusTone: FormFieldStatusTone;
  statusClass: string;
  wrapperClass: string;
  labelClass: string;
  inputClass: string;
  textareaClass: string;
  pickerBoxClass: string;
  pickerTextClass: string;
  hintClass: string;
  errorClass: string;
}

interface FormFieldData extends Record<string, unknown> {
  resolvedControlId: string;
  labelId: string;
  hintId: string;
  errorId: string;
  describedBy: string;
  resolvedAriaLabel: string;
  resolvedStatusClass: string;
}

function buildA11yPatch(props: FormFieldProps): FormFieldData {
  const rawId = String(props.controlId || props.field || "").trim();
  const resolvedControlId = rawId || "form-field-control";
  const labelId = `${resolvedControlId}-label`;
  const hintId = `${resolvedControlId}-hint`;
  const errorId = `${resolvedControlId}-error`;

  const describedIds: string[] = [];
  if (String(props.hint || "").trim()) describedIds.push(hintId);
  if (String(props.error || "").trim()) describedIds.push(errorId);

  const explicitAria = String(props.ariaLabel || "").trim();
  const labelText = String(props.label || "").trim();
  const regionSummary = String(props.regionDisplay || "").trim();
  const resolvedAriaLabel = explicitAria
    || (props.mode === "region" && regionSummary ? `${labelText}，当前选择 ${regionSummary}` : labelText);

  const customStatusClass = String(props.statusClass || "").trim();
  const resolvedStatusClass = customStatusClass
    || (props.statusTone === "ok" ? "inline-ok" : String(props.errorClass || "inline-err").trim() || "inline-err");

  return {
    resolvedControlId,
    labelId,
    hintId,
    errorId,
    describedBy: describedIds.join(" "),
    resolvedAriaLabel,
    resolvedStatusClass,
  };
}

Component<FormFieldProps, FormFieldData, {
  syncA11yState(): void;
  onNativeInput(e: WxInputEvent): void;
  onNativeConfirm(e: WxInputEvent): void;
  onNativeChange(e: WxPickerEvent<string[]>): void;
}>({
  options: {
    styleIsolation: "apply-shared",
  },
  properties: {
    mode: { type: String, value: "input" },
    controlId: { type: String, value: "" },
    field: { type: String, value: "" },
    label: { type: String, value: "" },
    ariaLabel: { type: String, value: "" },
    value: { type: String, value: "" },
    inputType: { type: String, value: "text" },
    password: { type: Boolean, value: false },
    placeholder: { type: String, value: "" },
    maxlength: { type: Number, value: 140 },
    confirmType: { type: String, value: "done" },
    disabled: { type: Boolean, value: false },
    regionValue: { type: Array, value: [] },
    regionDisplay: { type: String, value: "" },
    hint: { type: String, value: "" },
    reserveHintSpace: { type: Boolean, value: false },
    error: { type: String, value: "" },
    statusText: { type: String, value: "" },
    statusTone: { type: String, value: "error" },
    statusClass: { type: String, value: "" },
    wrapperClass: { type: String, value: "" },
    labelClass: { type: String, value: "field-label" },
    inputClass: { type: String, value: "big-input" },
    textareaClass: { type: String, value: "field-textarea" },
    pickerBoxClass: { type: String, value: "picker-box" },
    pickerTextClass: { type: String, value: "t-body" },
    hintClass: { type: String, value: "bin-hint block" },
    errorClass: { type: String, value: "inline-err" },
  },
  data: {
    resolvedControlId: "form-field-control",
    labelId: "form-field-control-label",
    hintId: "form-field-control-hint",
    errorId: "form-field-control-error",
    describedBy: "",
    resolvedAriaLabel: "",
    resolvedStatusClass: "inline-err",
  },
  lifetimes: {
    attached() {
      this.syncA11yState();
    },
  },
  observers: {
    "mode, controlId, field, label, ariaLabel, regionDisplay, hint, error, statusTone, statusClass, errorClass"() {
      this.syncA11yState();
    },
  },
  methods: {
    syncA11yState() {
      const next = buildA11yPatch(this.properties);
      const patch: Record<string, unknown> = {};
      if (next.resolvedControlId !== this.data.resolvedControlId) patch.resolvedControlId = next.resolvedControlId;
      if (next.labelId !== this.data.labelId) patch.labelId = next.labelId;
      if (next.hintId !== this.data.hintId) patch.hintId = next.hintId;
      if (next.errorId !== this.data.errorId) patch.errorId = next.errorId;
      if (next.describedBy !== this.data.describedBy) patch.describedBy = next.describedBy;
      if (next.resolvedAriaLabel !== this.data.resolvedAriaLabel) patch.resolvedAriaLabel = next.resolvedAriaLabel;
      if (next.resolvedStatusClass !== this.data.resolvedStatusClass) patch.resolvedStatusClass = next.resolvedStatusClass;
      if (Object.keys(patch).length > 0) this.setData(patch);
    },

    onNativeInput(e: WxInputEvent) {
      this.triggerEvent("input", {
        value: String(e?.detail?.value ?? ""),
        field: this.properties.field || this.properties.controlId || "",
      });
    },

    onNativeConfirm(e: WxInputEvent) {
      this.triggerEvent("confirm", {
        value: String(e?.detail?.value ?? this.properties.value ?? ""),
        field: this.properties.field || this.properties.controlId || "",
      });
    },

    onNativeChange(e: WxPickerEvent<string[]>) {
      this.triggerEvent("change", {
        value: Array.isArray(e?.detail?.value) ? e.detail.value : [],
        field: this.properties.field || this.properties.controlId || "",
      });
    },
  },
});
