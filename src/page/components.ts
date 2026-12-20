import { icon, type IconName } from "./icons.js";
import { h } from "./view.js";

export interface SwitchOptions {
  checked: boolean;
  disabled?: boolean;
  label: string;
  title?: string;
  focusKey?: string;
  onToggle: () => void;
}

export function createSwitch(doc: Document, options: SwitchOptions): HTMLButtonElement {
  const button = h(doc, "button", {
    type: "button",
    class: "rb-switch",
    role: "switch",
    "aria-checked": String(options.checked),
    "aria-label": options.label,
    title: options.title,
    disabled: options.disabled,
    "data-focus": options.focusKey,
  });
  const activate = () => {
    if (!button.disabled) options.onToggle();
  };
  button.addEventListener("click", activate);
  button.addEventListener("keydown", (event) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    activate();
  });
  return button;
}

export interface SelectOptions {
  label: string;
  /** Hover text, which a screen reader also gives as the control's description. */
  title?: string;
  focusKey?: string;
  options: readonly (readonly [string, string])[];
  value: string;
  disabled?: boolean;
  block?: boolean;
  /** An icon shown inside the box, before the selected text (W17). The select itself stays the native one. */
  leading?: HTMLElement | SVGElement | undefined;
  onChange: (value: string) => void;
}

export function createSelect(doc: Document, options: SelectOptions): HTMLElement {
  const select = h(doc, "select", {
    class: "rb-select",
    "aria-label": options.label,
    title: options.title,
    "data-focus": options.focusKey,
    disabled: options.disabled,
  });
  for (const [id, name] of options.options) {
    select.append(h(doc, "option", { value: id }, name));
  }
  select.value = options.value;
  select.addEventListener("change", () => options.onChange(select.value));
  const classes = ["rb-select-wrap", options.block && "rb-select-block", options.leading && "rb-select-iconed"];
  return h(doc, "span", { class: classes.filter(Boolean).join(" ") },
    ...(options.leading ? [options.leading] : []), select, icon(doc, "updown", "rb-select-caret"));
}

export interface MenuItem {
  label: string;
  /** An icon before the label (W17). */
  leading?: HTMLElement | SVGElement;
  secondary?: string;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  focusKey?: string;
  keepOpen?: boolean;
  onSelect: () => void;
}

export interface MenuOptions {
  menuKey: string;
  open: boolean;
  setOpen: (key: string | undefined, restoreFocusKey?: string) => void;
  triggerFocusKey: string;
  triggerLabel: string;
  triggerTitle?: string;
  triggerVariant?: "icon" | "secondary";
  triggerIcon?: IconName;
  triggerText?: string;
  disabled?: boolean;
  items: readonly MenuItem[];
}

export function createMenu(doc: Document, options: MenuOptions): HTMLElement {
  const isSecondary = options.triggerVariant === "secondary";
  const trigger = h(doc, "button", {
    type: "button",
    class: isSecondary ? "rb-btn rb-secondary" : "rb-icon-btn",
    "aria-haspopup": "menu",
    "aria-expanded": String(options.open),
    "aria-label": isSecondary ? undefined : options.triggerLabel,
    title: options.triggerTitle ?? options.triggerLabel,
    disabled: options.disabled,
    "data-focus": options.triggerFocusKey,
    "data-menu-trigger": options.menuKey,
  });
  if (isSecondary) {
    if (options.triggerIcon) trigger.append(icon(doc, options.triggerIcon));
    if (options.triggerText) trigger.append(options.triggerText);
  } else {
    trigger.append(icon(doc, options.triggerIcon ?? "more"));
  }

  const openAndFocus = (which: "first" | "last" = "first") => {
    if (trigger.disabled) return;
    const page = trigger.closest(".relay-baton-page");
    options.setOpen(options.menuKey);
    queueMicrotask(() => {
      const menu = Array.from(page?.querySelectorAll<HTMLElement>("[data-menu-popup]") ?? [])
        .find((el) => el.dataset.menuPopup === options.menuKey);
      if (!menu) return;
      const enabled = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
      const target = which === "last" ? enabled.at(-1) : enabled[0];
      target?.focus();
    });
  };

  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    if (options.open) options.setOpen(undefined, options.triggerFocusKey);
    else openAndFocus("first");
  });
  trigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      if (options.open) options.setOpen(undefined, options.triggerFocusKey);
      else openAndFocus("first");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      openAndFocus("last");
    }
  });

  const wrap = h(doc, "div", { class: options.open ? "rb-menu-wrap rb-menu-open" : "rb-menu-wrap" }, trigger);
  if (options.open) {
    const popup = h(doc, "div", {
      class: "rb-menu",
      role: "menu",
      "aria-label": options.triggerLabel,
      "data-menu-popup": options.menuKey,
    });
    const itemButtons: HTMLButtonElement[] = [];
    for (const item of options.items) {
      const btn = h(doc, "button", {
        type: "button",
        role: "menuitem",
        class: item.danger ? "rb-menu-item rb-danger-text" : "rb-menu-item",
        disabled: item.disabled,
        title: item.title,
        "data-focus": item.focusKey,
        tabindex: "-1",
      });
      const main = h(doc, "span", { class: "rb-menu-label" }, item.label);
      if (item.leading) btn.append(item.leading);
      btn.append(main);
      if (item.secondary) btn.append(h(doc, "span", { class: "rb-menu-sub" }, item.secondary));
      if (item.checked) btn.append(icon(doc, "check", "rb-menu-check"));
      const runItem = () => {
        if (btn.disabled) return;
        if (!item.keepOpen) options.setOpen(undefined, options.triggerFocusKey);
        item.onSelect();
      };
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        runItem();
      });
      itemButtons.push(btn);
      popup.append(btn);
    }

    popup.addEventListener("keydown", (event) => {
      const enabled = itemButtons.filter((b) => !b.disabled);
      const current = enabled.indexOf((popup.getRootNode() as Document | ShadowRoot).activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        const next = enabled.length ? enabled[(current + 1) % enabled.length] : undefined;
        next?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const prev = enabled.length ? enabled[(current - 1 + enabled.length) % enabled.length] : undefined;
        prev?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        enabled[0]?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        enabled.at(-1)?.focus();
      } else if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        options.setOpen(undefined, options.triggerFocusKey);
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        if (current >= 0) enabled[current]?.click();
      }
    });
    wrap.append(popup);
  }
  return wrap;
}

export interface StepperOptions {
  value: number;
  min: number;
  max: number;
  buttonStep: number;
  inputStep?: string;
  unit?: string;
  label: string;
  decLabel: string;
  incLabel: string;
  focusKey: string;
  disabled?: boolean;
  onCommit: (next: number) => void;
  onInvalid: () => void;
}

export function createStepper(doc: Document, options: StepperOptions): HTMLElement {
  const dec = h(doc, "button", {
    type: "button",
    class: "rb-stepper-btn",
    "aria-label": options.decLabel,
    title: options.decLabel,
    disabled: options.disabled || options.value <= options.min,
    "data-focus": `${options.focusKey}:dec`,
  }, icon(doc, "minus"));
  const inc = h(doc, "button", {
    type: "button",
    class: "rb-stepper-btn",
    "aria-label": options.incLabel,
    title: options.incLabel,
    disabled: options.disabled || options.value >= options.max,
    "data-focus": `${options.focusKey}:inc`,
  }, icon(doc, "plus"));
  const input = h(doc, "input", {
    type: "number",
    class: "rb-stepper-input rb-num",
    min: options.min,
    max: options.max,
    step: options.inputStep ?? "1",
    value: options.value,
    required: true,
    disabled: options.disabled,
    "aria-label": options.label,
    "data-focus": options.focusKey,
  });

  dec.addEventListener("click", () => {
    const next = Math.max(options.min, options.value - options.buttonStep);
    if (next !== options.value) options.onCommit(next);
  });
  inc.addEventListener("click", () => {
    const next = Math.min(options.max, options.value + options.buttonStep);
    if (next !== options.value) options.onCommit(next);
  });
  input.addEventListener("change", () => {
    if (!input.checkValidity()) {
      options.onInvalid();
      input.value = String(options.value);
      return;
    }
    const next = input.valueAsNumber;
    if (next !== options.value) options.onCommit(next);
  });

  const mid = h(doc, "span", { class: "rb-stepper-mid" }, input);
  if (options.unit) mid.append(h(doc, "span", { class: "rb-stepper-unit", "aria-hidden": "true" }, options.unit));
  return h(doc, "div", { class: "rb-stepper" }, dec, mid, inc);
}

export function createCallout(
  doc: Document,
  tone: "warn" | "danger",
  content: Node | string | readonly (Node | string)[],
  ...actions: HTMLElement[]
): HTMLElement {
  const body = Array.isArray(content)
    ? h(doc, "div", { class: "rb-grow rb-callout-text" }, ...content)
    : h(doc, "span", { class: "rb-grow rb-callout-text" }, content as Node | string);
  return h(doc, "div", { class: `rb-callout rb-callout-${tone}` },
    icon(doc, "alert", "rb-callout-icon"), body, ...actions);
}
