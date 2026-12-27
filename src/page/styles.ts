import { agentIconCss } from "../ui/agent-icon.js";
import { customStepCss } from "../ui/custom-step.js";
import { pageTokenCss } from "../ui/page-tokens.js";
import { ICON_SIZE } from "./view.js";

export const pageCss = pageTokenCss(".relay-baton-page") + `
.relay-baton-page {
  color: var(--rb-text);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.45;
  min-width: 0;
  min-height: 100%;
  padding: 16px clamp(16px, 3vw, 28px) 32px;
  container-type: inline-size;
}
.relay-baton-page *, .relay-baton-page *::before, .relay-baton-page *::after {
  box-sizing: border-box;
}
.relay-baton-page :where(button, input, select, textarea, summary, a) {
  font: inherit;
  color: inherit;
}
.relay-baton-page :where(button, input, select, textarea) {
  min-width: 0;
}
.relay-baton-page :where(h1, h2, h3, p, ul, ol) {
  margin: 0;
}
.relay-baton-page option {
  background: var(--rb-surface-solid);
  color: var(--rb-text);
}
.relay-baton-page :disabled {
  opacity: .5;
  cursor: default;
}
.relay-baton-page :focus-visible {
  outline: 2px solid var(--rb-accent);
  outline-offset: 2px;
}
.relay-baton-page [hidden] {
  display: none !important;
}
.relay-baton-page .rb-sr-only {
  clip-path: inset(50%);
  height: 1px;
  width: 1px;
  position: absolute;
  overflow: hidden;
  white-space: nowrap;
}
.relay-baton-page .rb-i {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
  flex: none;
}
.relay-baton-page .rb-t2 { color: var(--rb-text-2); }
.relay-baton-page .rb-t3 { color: var(--rb-text-3); }
.relay-baton-page .rb-ok-text { color: var(--rb-ok); }
.relay-baton-page .rb-warn-text { color: var(--rb-warn); }
.relay-baton-page .rb-danger-text { color: var(--rb-danger); }
.relay-baton-page .rb-num { font-variant-numeric: tabular-nums; }
.relay-baton-page .rb-ellipsis { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.relay-baton-page .rb-grow { flex: 1; min-width: 0; }

/* Header */
.relay-baton-page .rb-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 16px;
  margin-bottom: 16px;
}
.relay-baton-page .rb-seg {
  display: inline-flex;
  padding: 3px;
  gap: 2px;
  border-radius: 10px;
  background: var(--rb-control);
  border: 1px solid var(--rb-border);
}
.relay-baton-page .rb-seg button {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--rb-ctl-radius);
  background: transparent;
  font-size: 13px;
  font-weight: 500;
  color: var(--rb-text-2);
  cursor: pointer;
  white-space: nowrap;
}
.relay-baton-page .rb-seg button:hover {
  color: var(--rb-text);
}
.relay-baton-page .rb-seg button:is([aria-selected="true"], [aria-pressed="true"]) {
  background: var(--rb-surface-raised);
  color: var(--rb-text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, .18), 0 0 0 .5px var(--rb-border);
}
.relay-baton-page .rb-seg.rb-seg-sm button {
  height: 24px;
  padding: 0 11px;
  font-size: 12px;
}
.relay-baton-page .rb-seg .rb-n {
  margin-left: 5px;
  color: var(--rb-text-3);
  font-variant-numeric: tabular-nums;
}
.relay-baton-page .rb-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--rb-text);
}
.relay-baton-page .rb-status-text {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.relay-baton-page .rb-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--rb-text-3);
  flex: none;
}
.relay-baton-page .rb-dot.ok {
  background: var(--rb-ok);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--rb-ok) 20%, transparent);
}
.relay-baton-page .rb-dot.warn {
  background: var(--rb-warn);
}
.relay-baton-page .rb-dot.danger {
  background: var(--rb-danger);
}
.relay-baton-page .rb-dot.accent {
  background: var(--rb-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--rb-accent) 22%, transparent);
}

/* Banners below header */
.relay-baton-page .rb-health:not(:empty), .relay-baton-page .rb-notice:not(:empty) {
  margin-bottom: 12px;
}
.relay-baton-page .rb-callout {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px 12px;
  padding: 10px 12px;
  border-radius: 9px;
  font-size: 12.5px;
  color: var(--rb-text);
  overflow-wrap: anywhere;
}
.relay-baton-page .rb-callout-warn {
  background: color-mix(in srgb, var(--rb-warn) 9%, transparent);
  border: 1px solid color-mix(in srgb, var(--rb-warn) 24%, transparent);
}
.relay-baton-page .rb-callout-warn .rb-callout-icon {
  color: var(--rb-warn);
}
.relay-baton-page .rb-callout-danger {
  background: color-mix(in srgb, var(--rb-danger) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--rb-danger) 28%, transparent);
}
.relay-baton-page .rb-callout-danger .rb-callout-icon {
  color: var(--rb-danger);
}
.relay-baton-page .rb-callout-text {
  color: var(--rb-text);
}
.relay-baton-page .rb-callout-text p + p {
  margin-top: 4px;
}

/* Switch */
.relay-baton-page .rb-switch {
  position: relative;
  width: 36px;
  height: 21px;
  padding: 0;
  border-radius: 999px;
  border: 0;
  background: var(--rb-switch-off);
  cursor: pointer;
  flex: none;
  transition: background .15s;
}
.relay-baton-page .rb-switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 17px;
  height: 17px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, .35);
  transition: transform .15s;
}
.relay-baton-page .rb-switch[aria-checked="true"] {
  background: var(--rb-accent);
}
.relay-baton-page .rb-switch[aria-checked="true"]::after {
  transform: translateX(15px);
}

/* Cards & rows */
.relay-baton-page .rb-panel:focus {
  outline-offset: 4px;
}
.relay-baton-page .rb-card {
  position: relative;
  background: var(--rb-surface);
  border: 1px solid var(--rb-border);
  border-radius: var(--rb-radius);
}
.relay-baton-page[data-glass="on"] .rb-card {
  backdrop-filter: blur(22px) saturate(150%);
  -webkit-backdrop-filter: blur(22px) saturate(150%);
}
.relay-baton-page .rb-card:has(.rb-menu-open) {
  z-index: 25;
}
.relay-baton-page .rb-stack > * + * {
  margin-top: 16px;
}
.relay-baton-page .rb-card-h {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 16px 12px;
}
.relay-baton-page .rb-card-h h3 {
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -.005em;
}
.relay-baton-page .rb-card-h p {
  margin-top: 3px;
  font-size: 12px;
  color: var(--rb-text-2);
  text-wrap: pretty;
}
.relay-baton-page .rb-card-f {
  padding: 8px 10px;
  border-top: 1px solid var(--rb-divider);
}
.relay-baton-page .rb-card-f-note {
  padding: 10px 16px;
  font-size: 12px;
}
.relay-baton-page .rb-row {
  display: flex;
  align-items: center;
  gap: 16px;
  min-height: 54px;
  padding: 10px 16px;
  border-top: 1px solid var(--rb-divider);
}
.relay-baton-page .rb-card > .rb-row:first-child {
  border-top: 0;
}
.relay-baton-page .rb-row-main {
  flex: 1;
  min-width: 0;
}
.relay-baton-page .rb-label {
  font-size: 13px;
  font-weight: 500;
}
.relay-baton-page .rb-desc {
  margin-top: 2px;
  font-size: 12px;
  color: var(--rb-text-2);
}

/* Controls */
.relay-baton-page .rb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 28px;
  padding: 0 12px;
  border-radius: var(--rb-ctl-radius);
  border: 1px solid transparent;
  background: transparent;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--rb-text);
  cursor: pointer;
  white-space: nowrap;
}
.relay-baton-page .rb-btn.rb-primary {
  background: var(--rb-accent);
  color: var(--rb-accent-text);
}
.relay-baton-page .rb-btn.rb-primary:not(:disabled):hover {
  filter: brightness(1.06);
}
.relay-baton-page .rb-btn.rb-secondary {
  background: var(--rb-control);
  border-color: var(--rb-border);
}
.relay-baton-page .rb-btn.rb-secondary:not(:disabled):hover {
  background: var(--rb-control-hover);
}
.relay-baton-page .rb-btn.rb-ghost {
  color: var(--rb-text-2);
}
.relay-baton-page .rb-btn.rb-ghost:not(:disabled):hover {
  background: var(--rb-control);
  color: var(--rb-text);
}
.relay-baton-page .rb-btn.rb-ghost.rb-accent {
  color: var(--rb-accent);
}
.relay-baton-page .rb-btn.rb-danger-text {
  color: var(--rb-danger);
}
.relay-baton-page .rb-btn.rb-danger-text:not(:disabled):hover {
  color: var(--rb-danger);
  background: color-mix(in srgb, var(--rb-danger) 12%, transparent);
}
.relay-baton-page .rb-icon-btn {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: var(--rb-ctl-radius);
  border: 0;
  background: transparent;
  color: var(--rb-text-2);
  cursor: pointer;
  flex: none;
}
.relay-baton-page .rb-icon-btn:not(:disabled):hover {
  background: var(--rb-control);
  color: var(--rb-text);
}

/* Native select styled like mockup */
.relay-baton-page .rb-select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.relay-baton-page .rb-select-block {
  display: flex;
  width: 100%;
}
.relay-baton-page .rb-select {
  appearance: none;
  -webkit-appearance: none;
  height: 28px;
  padding: 0 26px 0 10px;
  border-radius: var(--rb-ctl-radius);
  border: 1px solid var(--rb-border);
  background: var(--rb-control);
  font-size: 12.5px;
  color: var(--rb-text);
  cursor: pointer;
  white-space: nowrap;
  max-width: 100%;
}
.relay-baton-page .rb-select:not(:disabled):hover {
  background: var(--rb-control-hover);
}
.relay-baton-page .rb-select:focus {
  outline: none;
  border-color: color-mix(in srgb, var(--rb-accent) 70%, transparent);
  box-shadow: 0 0 0 3px var(--rb-accent-soft);
}
.relay-baton-page .rb-select-block .rb-select {
  width: 100%;
}
.relay-baton-page .rb-select-caret {
  position: absolute;
  right: 8px;
  width: 12px;
  height: 12px;
  color: var(--rb-text-3);
  pointer-events: none;
}

/* Inputs */
.relay-baton-page .rb-input {
  height: 28px;
  padding: 0 10px;
  border-radius: var(--rb-ctl-radius);
  border: 1px solid var(--rb-border);
  background: var(--rb-control);
  font-size: 12.5px;
  color: var(--rb-text);
  outline: none;
}
.relay-baton-page .rb-input::placeholder {
  color: var(--rb-text-3);
}
.relay-baton-page .rb-input:focus {
  border-color: color-mix(in srgb, var(--rb-accent) 70%, transparent);
  box-shadow: 0 0 0 3px var(--rb-accent-soft);
}
.relay-baton-page .rb-input[aria-invalid="true"] {
  border-color: var(--rb-danger);
}
.relay-baton-page .rb-rename-input {
  font-size: 13.5px;
  font-weight: 600;
  width: min(320px, 100%);
}

/* Stepper */
.relay-baton-page .rb-stepper {
  display: inline-flex;
  align-items: center;
  height: 28px;
  border-radius: var(--rb-ctl-radius);
  border: 1px solid var(--rb-border);
  background: var(--rb-control);
  overflow: hidden;
  flex: none;
}
.relay-baton-page .rb-stepper-btn {
  width: 26px;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--rb-text-2);
  cursor: pointer;
  display: grid;
  place-items: center;
}
.relay-baton-page .rb-stepper-btn:not(:disabled):hover {
  background: var(--rb-control-hover);
  color: var(--rb-text);
}
.relay-baton-page .rb-stepper-mid {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: 60px;
  height: 100%;
  padding: 0 6px;
  border-inline: 1px solid var(--rb-divider);
}
.relay-baton-page .rb-stepper-input {
  width: 36px;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  text-align: center;
  font-size: 12.5px;
  color: var(--rb-text);
  outline: none;
  -moz-appearance: textfield;
}
.relay-baton-page .rb-stepper-input::-webkit-inner-spin-button,
.relay-baton-page .rb-stepper-input::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}
.relay-baton-page .rb-stepper:focus-within {
  border-color: color-mix(in srgb, var(--rb-accent) 70%, transparent);
  box-shadow: 0 0 0 3px var(--rb-accent-soft);
}
.relay-baton-page .rb-stepper-unit {
  font-size: 12px;
  color: var(--rb-text-2);
  white-space: nowrap;
}

/* Chips & tokens */
.relay-baton-page .rb-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--rb-text-2);
  background: var(--rb-control);
  border: 1px solid var(--rb-border);
  white-space: nowrap;
}
.relay-baton-page .rb-chip .rb-i {
  width: 12px;
  height: 12px;
}
.relay-baton-page .rb-chip-ok {
  color: var(--rb-ok);
  background: color-mix(in srgb, var(--rb-ok) 10%, transparent);
  border-color: color-mix(in srgb, var(--rb-ok) 24%, transparent);
}
.relay-baton-page .rb-chip-warn {
  color: var(--rb-warn);
  background: color-mix(in srgb, var(--rb-warn) 11%, transparent);
  border-color: color-mix(in srgb, var(--rb-warn) 28%, transparent);
}
.relay-baton-page .rb-chip-danger {
  color: var(--rb-danger);
  background: color-mix(in srgb, var(--rb-danger) 11%, transparent);
  border-color: color-mix(in srgb, var(--rb-danger) 28%, transparent);
}
.relay-baton-page .rb-chip-muted {
  color: var(--rb-text-3);
}
.relay-baton-page .rb-tokens {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}
.relay-baton-page .rb-token {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 6px 0 10px;
  border-radius: 999px;
  font-size: 12px;
  background: var(--rb-control);
  border: 1px solid var(--rb-border);
  white-space: nowrap;
}
.relay-baton-page .rb-token button {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border-radius: 50%;
  border: 0;
  background: transparent;
  color: var(--rb-text-3);
  cursor: pointer;
}
.relay-baton-page .rb-token button:not(:disabled):hover {
  background: var(--rb-control-hover);
  color: var(--rb-text);
}
.relay-baton-page .rb-token-link {
  padding: 0 10px;
  cursor: pointer;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-token-link:hover {
  background: var(--rb-control-hover);
  color: var(--rb-text);
}

/* Dropdown menu */
.relay-baton-page .rb-menu-wrap {
  position: relative;
  display: inline-flex;
  flex: none;
}
.relay-baton-page .rb-menu-wrap.rb-menu-open {
  z-index: 30;
}
.relay-baton-page .rb-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  min-width: 180px;
  max-width: 280px;
  padding: 4px;
  border-radius: 9px;
  background: var(--rb-surface-raised);
  border: 1px solid var(--rb-border);
  box-shadow: var(--rb-shadow);
  z-index: 40;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.relay-baton-page .rb-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 30px;
  padding: 5px 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  font-size: 12.5px;
  text-align: left;
  color: var(--rb-text);
  cursor: pointer;
}
.relay-baton-page .rb-menu-item:not(:disabled):hover,
.relay-baton-page .rb-menu-item:focus-visible {
  background: var(--rb-control-hover);
  outline: none;
}
.relay-baton-page .rb-menu-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.relay-baton-page .rb-menu-sub {
  font-size: 11.5px;
  color: var(--rb-text-3);
  white-space: nowrap;
}
.relay-baton-page .rb-menu-check {
  color: var(--rb-accent);
}

/* Toolbar */
.relay-baton-page .rb-toolbar {
  position: relative;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}
.relay-baton-page .rb-toolbar:has(.rb-menu-open) {
  z-index: 25;
}
.relay-baton-page .rb-toolbar .rb-lbl {
  font-size: 12.5px;
  color: var(--rb-text-2);
  margin-left: 4px;
}

/* Relay chain steps */
.relay-baton-page .rb-step-summary {
  overflow-wrap: anywhere;
  padding: 0;
  border: 0;
  background: transparent;
  text-align: start;
  cursor: pointer;
  color: inherit;
}
.relay-baton-page .rb-step-summary > span { display: block; }
.relay-baton-page .rb-steps {
  padding: 0;
  list-style: none;
  border-top: 1px solid var(--rb-divider);
}
.relay-baton-page .rb-step {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 62px;
  padding: 10px 12px 10px 60px;
  cursor: pointer;
}
.relay-baton-page .rb-step + .rb-step {
  border-top: 1px solid var(--rb-divider);
}
.relay-baton-page .rb-step::before {
  content: "";
  position: absolute;
  left: 32px;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--rb-border-strong);
}
.relay-baton-page .rb-step:first-child::before {
  top: 50%;
}
.relay-baton-page .rb-step:last-child::before {
  bottom: 50%;
}
.relay-baton-page .rb-step:first-child:last-child::before {
  display: none;
}
.relay-baton-page .rb-step.rb-step-open::before {
  bottom: auto;
  height: 31px;
}
.relay-baton-page .rb-step:hover {
  background: var(--rb-hover);
}
.relay-baton-page .rb-node {
  position: absolute;
  left: 21px;
  top: 31px;
  transform: translateY(-50%);
  width: 23px;
  height: 23px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--rb-text-2);
  background: var(--rb-surface-solid);
  border: 1px solid var(--rb-border-strong);
  font-variant-numeric: tabular-nums;
  z-index: 1;
}
.relay-baton-page[data-glass="on"] .rb-node {
  background: color-mix(in srgb, var(--rb-surface-solid) 92%, transparent);
}
.relay-baton-page .rb-node-hollow {
  width: 11px;
  height: 11px;
  left: 27px;
  border: 1.5px solid var(--rb-text-3);
}
.relay-baton-page .rb-step-start {
  min-height: 46px;
  cursor: default;
}
.relay-baton-page .rb-step-start:hover {
  background: transparent;
}
.relay-baton-page .rb-step-start .rb-node {
  top: 23px;
}
.relay-baton-page .rb-step-off > :is(.rb-node, .rb-step-summary, .rb-avatar, .rb-step-icon, .rb-tags) {
  opacity: .65;
}
.relay-baton-page .rb-grip {
  position: absolute;
  left: 2px;
  top: 31px;
  transform: translateY(-50%);
  width: 20px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--rb-text-3);
  display: grid;
  place-items: center;
  cursor: grab;
  opacity: 0;
  transition: opacity .12s;
}
.relay-baton-page .rb-grip:active {
  cursor: grabbing;
}
.relay-baton-page .rb-step:hover .rb-grip,
.relay-baton-page .rb-step:focus-within .rb-grip,
.relay-baton-page .rb-grip:focus-visible {
  opacity: 1;
}
.relay-baton-page .rb-avatar {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  flex: none;
  font-size: 12px;
  font-weight: 700;
  color: var(--rb-text-2);
  background: var(--rb-control);
  border: 1px solid var(--rb-border);
}
/* Agent icons (design §14) */
${agentIconCss(".relay-baton-page")}
${customStepCss(".relay-baton-page")}
/* A step's icon has no frame. Its margin keeps the 30px that the lettered square (.rb-avatar) takes, so the text does not move when it arrives. */
.relay-baton-page .rb-step-icon {
  margin: 0 calc((30px - ${ICON_SIZE.step}px) / 2);
}
.relay-baton-page .rb-agent-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.relay-baton-page .rb-watch-meta > .rb-agent-icon {
  margin-inline-end: -3px;
}
.relay-baton-page .rb-select-iconed > .rb-agent-icon {
  position: absolute;
  left: 9px;
  top: 50%;
  transform: translateY(-50%);
  pointer-events: none;
}
.relay-baton-page .rb-select-iconed .rb-select {
  padding-left: 32px;
}
.relay-baton-page .rb-ask-setting {
  margin-bottom: 16px;
}
.relay-baton-page .rb-name {
  font-size: 13px;
  font-weight: 600;
}
.relay-baton-page .rb-meta {
  margin-top: 2px;
  font-size: 12px;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-meta i {
  font-style: normal;
  color: var(--rb-text-3);
  margin: 0 5px;
}
.relay-baton-page .rb-tags {
  max-width: 48%;
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.relay-baton-page .rb-step.rb-step-open {
  flex-wrap: wrap;
  background: var(--rb-hover);
}
.relay-baton-page .rb-edit {
  flex-basis: 100%;
  margin-top: 12px;
  cursor: default;
}
.relay-baton-page .rb-grid4 {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.relay-baton-page .rb-field label {
  display: block;
  margin-bottom: 6px;
  font-size: 12px;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-field .rb-input {
  width: 100%;
}
.relay-baton-page .rb-note {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  font-size: 12px;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-edit-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--rb-divider);
}

/* Sticky save bar */
.relay-baton-page .rb-savebar {
  position: sticky;
  bottom: 16px;
  z-index: 15;
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 16px;
  padding: 10px 10px 10px 16px;
  border-radius: var(--rb-radius);
  background: var(--rb-surface-raised);
  border: 1px solid var(--rb-border);
  box-shadow: var(--rb-shadow);
  font-size: 12.5px;
}

/* Records */
.relay-baton-page .rb-day {
  margin: 16px 2px 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-day:first-of-type {
  margin-top: 0;
}
.relay-baton-page .rb-rec + .rb-rec {
  border-top: 1px solid var(--rb-divider);
}
.relay-baton-page .rb-rec.rb-record-highlight {
  background: var(--rb-accent-soft);
  box-shadow: inset 2px 0 0 var(--rb-accent);
}
.relay-baton-page .rb-rec-h {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 60px;
  padding: 10px 16px;
}
.relay-baton-page button.rb-rec-h {
  width: 100%;
  text-align: start;
  border: 0;
  background: transparent;
  cursor: pointer;
}
.relay-baton-page button.rb-rec-h:hover {
  background: var(--rb-hover);
}
.relay-baton-page .rb-st {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  flex: none;
}
.relay-baton-page .rb-st .rb-i {
  width: 15px;
  height: 15px;
}
.relay-baton-page .rb-st.ok {
  color: var(--rb-ok);
  background: color-mix(in srgb, var(--rb-ok) 13%, transparent);
}
.relay-baton-page .rb-st.warn {
  color: var(--rb-warn);
  background: color-mix(in srgb, var(--rb-warn) 14%, transparent);
}
.relay-baton-page .rb-st.accent {
  color: var(--rb-accent);
  background: var(--rb-accent-soft);
}
.relay-baton-page .rb-st.muted {
  color: var(--rb-text-2);
  background: var(--rb-control);
}
.relay-baton-page .rb-rec .rb-title {
  display: block;
  font-size: 13px;
  font-weight: 600;
}
.relay-baton-page .rb-rec .rb-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.relay-baton-page .rb-rec-arrow {
  width: 12px;
  height: 12px;
  color: var(--rb-text-3);
}
.relay-baton-page .rb-time {
  font-size: 12px;
  color: var(--rb-text-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.relay-baton-page .rb-chev {
  color: var(--rb-text-3);
  transition: transform .15s;
}
.relay-baton-page .rb-rec-open .rb-chev {
  transform: rotate(180deg);
}
.relay-baton-page .rb-rec-body {
  padding: 0 16px 14px 54px;
}
.relay-baton-page .rb-rec-body > * + * {
  margin-top: 10px;
}
.relay-baton-page .rb-rec-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  font-size: 12px;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-tl {
  list-style: none;
  margin-top: 2px;
  padding: 0;
  position: relative;
}
.relay-baton-page .rb-tl::before {
  content: "";
  position: absolute;
  left: 5px;
  top: 10px;
  bottom: 10px;
  width: 1px;
  background: var(--rb-border-strong);
}
.relay-baton-page .rb-tl li {
  position: relative;
  display: grid;
  grid-template-columns: 70px minmax(0, 1fr) auto;
  gap: 8px 12px;
  align-items: center;
  min-height: 30px;
  padding-left: 22px;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.relay-baton-page .rb-tl li::before {
  content: "";
  position: absolute;
  left: 1px;
  top: 50%;
  width: 9px;
  height: 9px;
  margin-top: -4.5px;
  border-radius: 50%;
  background: var(--rb-surface-solid);
  border: 1.5px solid var(--rb-text-3);
}
.relay-baton-page .rb-tl li.rb-tl-ok::before {
  border-color: var(--rb-ok);
  background: var(--rb-ok);
}
.relay-baton-page .rb-tl li.rb-tl-warn::before {
  border-color: var(--rb-warn);
}
.relay-baton-page .rb-tl time,
.relay-baton-page .rb-tl-num {
  color: var(--rb-text-3);
  font-variant-numeric: tabular-nums;
  font-size: 12px;
}
.relay-baton-page .rb-tl .rb-sub {
  color: var(--rb-text-2);
}
.relay-baton-page .rb-attempt-block {
  margin-top: 10px;
}
.relay-baton-page .rb-attempt-heading {
  font-size: 12px;
  font-weight: 500;
  color: var(--rb-text-2);
  margin-bottom: 4px;
}
.relay-baton-page .rb-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  font-size: 12px;
  color: var(--rb-accent);
  text-decoration: none;
  cursor: pointer;
  white-space: nowrap;
}
.relay-baton-page .rb-link:hover {
  text-decoration: underline;
}
.relay-baton-page .rb-link .rb-i {
  width: 12px;
  height: 12px;
}

/* Settings */
.relay-baton-page .rb-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.relay-baton-page .rb-stat {
  padding: 14px 16px 15px;
}
.relay-baton-page .rb-stat + .rb-stat {
  border-left: 1px solid var(--rb-divider);
}
.relay-baton-page .rb-stat .rb-k {
  font-size: 12px;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-stat .rb-v {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-top: 4px;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -.01em;
  font-variant-numeric: tabular-nums;
}
.relay-baton-page .rb-stat .rb-v-status {
  align-items: center;
}
.relay-baton-page .rb-stat .rb-v small {
  font-size: 12px;
  font-weight: 400;
  color: var(--rb-text-3);
}
.relay-baton-page .rb-list-h {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px 8px;
  border-top: 1px solid var(--rb-divider);
  font-size: 12px;
  font-weight: 600;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-watch-next {
  width: 240px;
  flex: none;
  font-size: 12px;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-watch-next b {
  display: block;
  font-weight: 500;
  color: var(--rb-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.relay-baton-page .rb-watch-meta {
  display: flex;
  align-items: center;
  gap: 8px;
}
.relay-baton-page .rb-watch-gap {
  width: 7px;
  flex: none;
}
.relay-baton-page .rb-watch > .rb-chip {
  flex: none;
}
.relay-baton-page .rb-watch-excluded .rb-row-main,
.relay-baton-page .rb-watch-excluded .rb-watch-next {
  opacity: .48;
}
.relay-baton-page .rb-folder-form {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}
.relay-baton-page .rb-folder-form .rb-input {
  flex: 1;
}
.relay-baton-page .rb-swatches {
  display: flex;
  gap: 12px;
  align-items: center;
}
.relay-baton-page .rb-sw {
  position: relative;
  width: 22px;
  height: 22px;
  padding: 0;
  border-radius: 50%;
  border: 0;
  cursor: pointer;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .18);
}
.relay-baton-page .rb-sw[aria-checked="true"]::after {
  content: "";
  position: absolute;
  inset: -4px;
  border-radius: 50%;
  border: 2px solid var(--rb-text);
}
.relay-baton-page .rb-empty {
  padding: 18px 16px 20px;
  font-size: 12.5px;
  color: var(--rb-text-3);
  text-align: center;
  border-top: 1px solid var(--rb-divider);
}
.relay-baton-page .rb-card > .rb-empty:first-child {
  border-top: 0;
}

/* Advanced section */
.relay-baton-page details.rb-adv summary {
  list-style: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 16px;
  cursor: pointer;
  font-size: 13.5px;
  font-weight: 600;
}
.relay-baton-page details.rb-adv summary::-webkit-details-marker {
  display: none;
}
.relay-baton-page details.rb-adv summary .rb-chev {
  margin-left: auto;
}
.relay-baton-page details.rb-adv[open] summary .rb-chev {
  transform: rotate(180deg);
}
.relay-baton-page details.rb-adv summary .rb-adv-sub {
  font-size: 12px;
  font-weight: 400;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-adv-row {
  display: block;
}
.relay-baton-page .rb-adv-top {
  display: flex;
  align-items: center;
  gap: 12px 16px;
  flex-wrap: wrap;
}
.relay-baton-page .rb-adv-form {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.relay-baton-page .rb-adv-form .rb-input {
  width: min(260px, 100%);
}
.relay-baton-page .rb-adv-extra {
  margin-top: 10px;
}
.relay-baton-page .rb-adv-extra > * + * {
  margin-top: 8px;
}
.relay-baton-page .rb-dry-run-text {
  background: var(--rb-control);
  border: 1px solid var(--rb-border);
  border-radius: var(--rb-ctl-radius);
  font-family: var(--rb-mono);
  font-size: 12px;
  line-height: 1.55;
  margin: 0;
  max-block-size: 20rem;
  overflow: auto;
  overflow-wrap: anywhere;
  padding: 12px;
  white-space: pre-wrap;
}
.relay-baton-page .rb-kv {
  display: flex;
  gap: 8px 18px;
  flex-wrap: wrap;
  margin-top: 6px;
  font-size: 12px;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-kv b {
  font-weight: 500;
  color: var(--rb-text);
  font-variant-numeric: tabular-nums;
}

/* Modal dialog */
.relay-baton-page .rb-dialog::backdrop {
  background: rgba(0, 0, 0, .48);
}
.relay-baton-page .rb-dialog {
  padding: 0;
  width: min(540px, calc(100vw - 32px));
  max-height: min(84vh, 720px);
  display: flex;
  flex-direction: column;
  border-radius: var(--rb-radius);
  background: var(--rb-surface-raised);
  border: 1px solid var(--rb-border);
  box-shadow: var(--rb-shadow);
  color: var(--rb-text);
  overflow: hidden;
}
.relay-baton-page .rb-dialog-h {
  padding: 16px 20px 12px;
  border-bottom: 1px solid var(--rb-divider);
}
.relay-baton-page .rb-dialog-h h2 {
  font-size: 15px;
  font-weight: 600;
}
.relay-baton-page .rb-dialog-body {
  padding: 16px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
  font-size: 12.5px;
  line-height: 1.55;
}
.relay-baton-page .rb-dialog-group h3 {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--rb-text);
  margin-bottom: 6px;
}
.relay-baton-page .rb-dialog-group ul {
  padding-left: 18px;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-dialog-group li + li {
  margin-top: 4px;
}
.relay-baton-page .rb-dialog-f {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 20px;
  border-top: 1px solid var(--rb-divider);
}

/* Asking confirmation panel in Records */
.relay-baton-page .rb-ask-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  margin-bottom: 12px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--rb-warn) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--rb-warn) 26%, transparent);
}
.relay-baton-page .rb-ask-summary {
  font-size: 12.5px;
  color: var(--rb-text);
  overflow-wrap: anywhere;
}
.relay-baton-page .rb-ask-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
/* W27: the row that carries on in the original conversation takes the whole width; on a narrow screen its words wrap, the time stays right. */
.relay-baton-page .rb-btn.rb-ask-resume {
  width: 100%;
  height: auto;
  min-height: 28px;
  padding: 5px 12px;
  justify-content: space-between;
  gap: 10px;
  white-space: normal;
  text-align: start;
}
.relay-baton-page .rb-ask-resume-text {
  min-width: 0;
}
.relay-baton-page .rb-ask-resume-when {
  flex: none;
  font-size: 11.5px;
  color: var(--rb-text-2);
  white-space: nowrap;
}
.relay-baton-page .rb-ask-picker {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  border-radius: 8px;
  background: var(--rb-control);
  border: 1px solid var(--rb-border);
}
.relay-baton-page .rb-ask-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-height: 36px;
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: var(--rb-ctl-radius);
  background: transparent;
  text-align: left;
  cursor: pointer;
}
.relay-baton-page .rb-ask-opt:not(:disabled):hover {
  background: var(--rb-control-hover);
  border-color: var(--rb-border);
}
.relay-baton-page .rb-ask-opt:disabled {
  opacity: 1;
}
.relay-baton-page .rb-ask-opt:disabled .rb-ask-opt-main {
  opacity: .55;
}
.relay-baton-page .rb-ask-opt-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}
.relay-baton-page .rb-ask-opt-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 500;
}
.relay-baton-page .rb-ask-opt-sub {
  font-size: 11.5px;
  color: var(--rb-text-2);
}
.relay-baton-page .rb-ask-opt-reason {
  font-size: 11.5px;
  color: var(--rb-warn);
  white-space: nowrap;
  flex: none;
}

/* Narrow layouts (720px and below) */
@container (max-width: 760px) {
  .relay-baton-page .rb-grid4 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .relay-baton-page .rb-row.rb-watch {
    flex-wrap: wrap;
    gap: 10px 12px;
  }
  .relay-baton-page .rb-watch-next {
    width: auto;
    flex: 1 1 200px;
  }
  .relay-baton-page .rb-stats {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
@container (max-width: 560px) {
  .relay-baton-page .rb-grid4 {
    grid-template-columns: minmax(0, 1fr);
  }
  .relay-baton-page .rb-stats {
    grid-template-columns: minmax(0, 1fr);
  }
  .relay-baton-page .rb-stat + .rb-stat {
    border-left: 0;
    border-top: 1px solid var(--rb-divider);
  }
  .relay-baton-page .rb-rec-body {
    padding-left: 16px;
  }
  .relay-baton-page .rb-tl li {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .relay-baton-page .rb-tl li > :first-child {
    grid-column: 1 / -1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .relay-baton-page *, .relay-baton-page *::before, .relay-baton-page *::after {
    animation: none !important;
    transition: none !important;
    scroll-behavior: auto !important;
  }
}
`;
