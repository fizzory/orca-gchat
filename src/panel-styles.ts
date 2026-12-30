// Stylesheet for the isolated `ui: "html"` Google Chat connector panel.
// Obeys Rev 5 /refactoring-ui constrained scales, /interface-design borderless + motion rules,
// /microinteractions feedback states, and Modern Web Guidance native <dialog> top-layer rules.
export const PANEL_CSS = `
:root,
html.dark {
  --og-bg: var(--orca-background, #11141b);
  --og-card: #1a1f2b;
  --og-elevated: #232a3b;
  --og-floating: #2c3549;
  --og-modal-item: #333e55;
  --og-modal-item-on: #3a4763;
  --og-badge-bg: #232a3b;
  --og-fg: var(--orca-foreground, #f3f5f9);
  --og-muted-fg: #b6c0d4;
  --og-primary: #7aaeff;
  --og-primary-hover: #639cff;
  --og-primary-fg: #0b1220;
  --og-input-border: #8290a8;
  --og-btn2-bg: #2b3448;
  --og-btn2-border: #8492ab;
  --og-ok: #15803d;
  --og-ok-fg: #4ade80;
  --og-ok-bg: rgb(34 197 94 / 0.16);
  --og-warn: #d97706;
  --og-dot-warn: #f59e0b;
  --og-warn-fg: #fde047;
  --og-warn-bg: rgb(245 158 11 / 0.16);
  --og-err-solid: #dc2626;
  --og-err-solid-hover: #b91c1c;
  --og-err-fg: #fca5a5;
  --og-err-bg: rgb(239 68 68 / 0.18);
  --og-badge-accent-bg: rgb(122 174 255 / 0.18);
  --og-badge-accent-fg: #cce0ff;
  --og-sw-off: #556075;
  --og-sw-off-border: #8492ab;
  --og-sw-thumb: #f8fafc;
  --og-focus: var(--orca-ring, #93bfff);
  --og-backdrop: rgb(8 10 15 / 0.72);
  --og-hover-tint: rgb(255 255 255 / 0.06);
  --og-shadow-md: 0 2px 4px rgb(0 0 0 / 0.32), 0 8px 16px rgb(0 0 0 / 0.38), inset 0 1px 0 rgb(255 255 255 / 0.07);
  --og-shadow-xl: 0 8px 16px rgb(0 0 0 / 0.44), 0 20px 32px rgb(0 0 0 / 0.54), inset 0 1px 0 rgb(255 255 255 / 0.10);
  --og-scroll-shadow: rgb(0 0 0 / 0.45);
  --og-dot-ring: var(--og-elevated);
  color-scheme: dark;
}

html.light {
  --og-bg: var(--orca-background, #ffffff);
  --og-card: #f4f6fa;
  --og-elevated: #ffffff;
  --og-floating: #ffffff;
  --og-modal-item: #f4f6fa;
  --og-modal-item-on: #ebf0fb;
  --og-badge-bg: #e8edf5;
  --og-fg: var(--orca-foreground, #111827);
  --og-muted-fg: #4b5563;
  --og-primary: #1d4ed8;
  --og-primary-hover: #1e40af;
  --og-primary-fg: #ffffff;
  --og-input-border: #6b7280;
  --og-btn2-bg: #ffffff;
  --og-btn2-border: #6b7280;
  --og-ok: #15803d;
  --og-ok-fg: #166534;
  --og-ok-bg: rgb(21 128 61 / 0.12);
  --og-warn: #b45309;
  --og-dot-warn: #b45309;
  --og-warn-fg: #92400e;
  --og-warn-bg: rgb(180 83 9 / 0.12);
  --og-err-solid: #b91c1c;
  --og-err-solid-hover: #991b1b;
  --og-err-fg: #991b1b;
  --og-err-bg: rgb(185 28 28 / 0.12);
  --og-badge-accent-bg: rgb(29 78 216 / 0.12);
  --og-badge-accent-fg: #1e40af;
  --og-sw-off: #6b7280;
  --og-sw-off-border: #4b5563;
  --og-sw-thumb: #ffffff;
  --og-focus: var(--orca-ring, #1d4ed8);
  --og-backdrop: rgb(17 24 39 / 0.44);
  --og-hover-tint: rgb(17 24 39 / 0.05);
  --og-shadow-md: 0 1px 2px rgb(17 24 39 / 0.06), 0 4px 12px rgb(17 24 39 / 0.09);
  --og-shadow-xl: 0 8px 16px rgb(17 24 39 / 0.10), 0 20px 32px rgb(17 24 39 / 0.16);
  --og-scroll-shadow: rgb(17 24 39 / 0.18);
  --og-dot-ring: var(--og-elevated);
  color-scheme: light;
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

html,
body {
  margin: 0;
  padding: 0;
  background: var(--og-bg);
  color: var(--og-fg);
  font-family: var(--orca-font-sans, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  line-height: 1.5;
  text-align: start;
}

.og-root {
  display: flex;
  flex-direction: column;
  gap: 24px;
  padding: 16px;
  min-block-size: 100vh;
  background: var(--og-bg);
  color: var(--og-fg);
}

.og-root-tight {
  gap: 16px;
}

.og-main {
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.og-main-tight {
  gap: 16px;
}

/* Honor the HTML hidden attribute even on flex/inline-flex components. */
[hidden] {
  display: none !important;
}

.og-sr-only {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}

:where(button, select, input, textarea) {
  font: inherit;
  color: inherit;
}

:where(button) {
  cursor: pointer;
  border: 0;
  background: transparent;
  padding: 0;
  margin: 0;
  text-align: start;
}

:where(button:disabled) {
  cursor: not-allowed;
}

h1,
h2,
h3,
h4,
p,
fieldset {
  margin: 0;
}

fieldset {
  border: 0;
  padding: 0;
  min-inline-size: 0;
}

legend {
  padding: 0;
}

/* Modular type scale: strictly 12 / 14 / 16 / 18px, weights 400 / 500 / 600 / 700 */
.og-h2 {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--og-fg);
  white-space: nowrap;
}

.og-dialog-title {
  font-size: 18px;
  font-weight: 700;
  line-height: 1.25;
  letter-spacing: -0.01em;
  color: var(--og-fg);
}

.og-h3 {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--og-fg);
  min-inline-size: 0;
  overflow-wrap: anywhere;
}

.og-eyebrow {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--og-muted-fg);
  white-space: nowrap;
}

.og-muted {
  color: var(--og-muted-fg);
  font-size: 12px;
  font-weight: 400;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.og-strong {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--og-fg);
  overflow-wrap: anywhere;
}

.og-body {
  font-size: 14px;
  font-weight: 400;
  line-height: 1.5;
  color: var(--og-fg);
  overflow-wrap: anywhere;
}

.og-err-text {
  color: var(--og-err-fg);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.og-warn-text {
  color: var(--og-warn-fg);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.og-mono {
  font-family: var(--orca-font-mono, ui-monospace, Menlo, Consolas, monospace);
  font-size: 14px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--og-fg);
  min-inline-size: 0;
  overflow-wrap: anywhere;
  text-align: end;
}

.og-mono-inline {
  font-family: var(--orca-font-mono, ui-monospace, Menlo, Consolas, monospace);
  font-size: 12px;
  font-weight: 500;
  color: var(--og-muted-fg);
  overflow-wrap: anywhere;
  user-select: all;
}

.og-mono-block {
  font-family: var(--orca-font-mono, ui-monospace, Menlo, Consolas, monospace);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--og-fg);
  background: var(--og-bg);
  border-radius: 8px;
  padding: 8px 16px;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  margin: 0;
}

/* Icons & RTL mirroring */
.og-ico {
  inline-size: 16px;
  block-size: 16px;
  flex: none;
  display: block;
}

.og-ico-sm {
  inline-size: 12px;
  block-size: 12px;
}

.og-rtl-flip {
  display: inline-flex;
  vertical-align: middle;
  flex: none;
}

.og-rtl-flip:dir(rtl) {
  scale: -1 1;
}

/* Top bar */
.og-header-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.og-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.og-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  min-inline-size: 0;
  flex-wrap: nowrap;
}

.og-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-inline-start: auto;
  flex: none;
}

.og-gear-wrap {
  position: relative;
  display: inline-flex;
  flex: none;
}

.og-gear-badge {
  position: absolute;
  inset-block-start: 4px;
  inset-inline-end: 4px;
  inline-size: 14px;
  block-size: 14px;
  border-radius: 9999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--og-bg);
  pointer-events: none;
}

.og-gear-badge-err {
  color: var(--og-err-fg);
}

.og-gear-badge-warn {
  color: var(--og-warn-fg);
}

/* Badges (12px min, radius 9999px) */
.og-badge {
  display: inline-flex;
  align-items: center;
  align-self: flex-start;
  inline-size: fit-content;
  max-inline-size: 100%;
  gap: 4px;
  padding-block: 4px;
  padding-inline: 8px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  background: var(--og-badge-bg);
  color: var(--og-muted-fg);
  white-space: nowrap;
}

.og-dialog-card .og-badge:not([class*="og-badge-"]) {
  background: var(--og-modal-item);
}

.og-section-head .og-badge,
.og-section-title-row .og-badge,
.og-title-group .og-badge,
.og-row-main > .og-badge {
  align-self: center;
}

.og-badge-ok {
  background: var(--og-ok-bg);
  color: var(--og-ok-fg);
}

.og-badge-warn {
  background: var(--og-warn-bg);
  color: var(--og-warn-fg);
}

.og-badge-err {
  background: var(--og-err-bg);
  color: var(--og-err-fg);
}

.og-badge-accent {
  background: var(--og-badge-accent-bg);
  color: var(--og-badge-accent-fg);
}

.og-badge-owner {
  background: var(--og-elevated);
  color: var(--og-muted-fg);
  font-weight: 500;
  align-self: center;
}

.og-check-pass {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--og-muted-fg);
  white-space: nowrap;
  flex: none;
}

.og-check-ico {
  color: var(--og-ok-fg);
}

/* Buttons: uniform 44px touch target, 8px radius */
.og-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-block-size: 44px;
  min-inline-size: 44px;
  max-inline-size: 100%;
  padding-block: 8px;
  padding-inline: 16px;
  border-radius: 8px;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.25;
  background: var(--og-btn2-bg);
  border: 1px solid var(--og-btn2-border);
  color: var(--og-fg);
  white-space: normal;
  text-align: center;
  overflow-wrap: anywhere;
  outline: 1px solid transparent;
  transition: background-color 150ms ease-out, color 150ms ease-out, border-color 150ms ease-out;
}

.og-btn:hover:not(:disabled) {
  background: var(--og-elevated);
}

.og-btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--og-muted-fg);
  padding-inline: 8px;
}

.og-btn-ghost:hover:not(:disabled) {
  background: var(--og-hover-tint);
  color: var(--og-fg);
}

.og-btn-primary {
  background: var(--og-primary);
  border-color: transparent;
  color: var(--og-primary-fg);
}

.og-btn-primary:hover:not(:disabled) {
  background: var(--og-primary-hover);
}

.og-btn-danger-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--og-err-fg);
  padding-inline: 8px;
}

.og-btn-danger-ghost:hover:not(:disabled) {
  background: var(--og-err-bg);
}

.og-btn-danger-solid {
  background: var(--og-err-solid);
  border-color: transparent;
  color: #ffffff;
}

.og-btn-danger-solid:hover:not(:disabled) {
  background: var(--og-err-solid-hover);
}

.og-btn-sm {
  padding-inline: 8px;
  font-size: 12px;
}

.og-account-btn {
  inline-size: 100%;
  justify-content: space-between;
  text-align: start;
  font-weight: 500;
}

.og-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-inline-size: 44px;
  min-block-size: 44px;
  border-radius: 8px;
  color: var(--og-muted-fg);
  background: transparent;
  flex: none;
  outline: 1px solid transparent;
  transition: background-color 150ms ease-out, color 150ms ease-out;
}

.og-icon-btn:hover:not(:disabled) {
  background: var(--og-hover-tint);
  color: var(--og-fg);
}

.og-icon-btn-add {
  background: var(--og-card);
  border: 0;
  color: var(--og-fg);
  border-radius: 9999px;
  outline: 1px solid transparent;
}

.og-icon-btn-add:hover:not(:disabled) {
  background: var(--og-elevated);
}

:disabled,
.og-is-disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

/* Global listener switch */
.og-switch-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-inline-size: 44px;
  min-block-size: 44px;
  padding-inline: 4px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--og-muted-fg);
  outline: 1px solid transparent;
  transition: background-color 150ms ease-out, color 150ms ease-out;
}

.og-switch-btn:hover:not(:disabled) {
  background: var(--og-hover-tint);
  color: var(--og-fg);
}

.og-switch-track {
  display: inline-flex;
  align-items: center;
  inline-size: 36px;
  block-size: 20px;
  padding: 2px;
  border-radius: 9999px;
  background: var(--og-sw-off);
  border: 1px solid var(--og-sw-off-border);
  flex: none;
  transition: background-color 150ms ease-out, border-color 150ms ease-out;
}

.og-switch-track-on {
  background: var(--og-ok);
  border-color: var(--og-ok);
}

.og-switch-thumb {
  inline-size: 14px;
  block-size: 14px;
  border-radius: 9999px;
  background: var(--og-sw-thumb);
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.3);
  translate: 0 0;
  transition: translate 180ms ease-out;
}

.og-switch-track-on .og-switch-thumb {
  translate: 16px 0;
}

.og-switch-track-on .og-switch-thumb:dir(rtl) {
  translate: -16px 0;
}

/* Unified Bot Selector Header Card (L2) + Floating Listbox (L3) */
.og-selector-wrap {
  display: flex;
  flex-direction: column;
  position: relative;
}

.og-bot-selector {
  --og-dot-ring: var(--og-elevated);
  display: flex;
  align-items: center;
  gap: 8px;
  inline-size: 100%;
  min-block-size: 64px;
  padding-block: 8px;
  padding-inline: 8px;
  border-radius: 16px;
  background: var(--og-elevated);
  color: var(--og-fg);
  box-shadow: var(--og-shadow-md);
  outline: 1px solid transparent;
  transition: background-color 150ms ease-out, box-shadow 200ms ease-out;
}

.og-bot-selector:hover {
  background: var(--og-floating);
}

.og-bot-selector-open {
  --og-dot-ring: var(--og-floating);
  background: var(--og-floating);
  box-shadow: var(--og-shadow-md);
}

.og-bot-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-inline-size: 0;
  flex: 1;
}

.og-bot-name {
  font-size: 18px;
  font-weight: 700;
  line-height: 1.25;
  letter-spacing: -0.015em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.og-bot-sub {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 4px;
  row-gap: 0;
  color: var(--og-muted-fg);
  font-size: 12px;
  font-weight: 400;
  line-height: 1.5;
}

.og-bot-sub-part {
  white-space: nowrap;
}

.og-bot-sub-host {
  overflow-wrap: anywhere;
}

.og-chevron,
.og-disclosure-chev {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--og-muted-fg);
  flex: none;
  margin-inline-start: auto;
  transition: rotate 200ms ease-out;
  transition: rotate 400ms linear(0, .45 15%, 1.08 35%, .97 55%, 1.01 75%, 1);
}

.og-chevron-open,
details[open] .og-disclosure-chev {
  rotate: 180deg;
}

.og-dropdown-menu {
  --og-dot-ring: var(--og-floating);
  position: absolute;
  inset-block-start: calc(100% + 8px);
  inset-inline: 0;
  z-index: 20;
  max-block-size: 320px;
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  background: var(--og-floating);
  box-shadow: var(--og-shadow-xl);
  outline: 1px solid transparent;
  opacity: 1;
  translate: 0 0;
  transition: opacity 150ms ease-out, translate 200ms ease-out, display 150ms ease-out, overlay 150ms ease-out;
  transition: opacity 150ms ease-out, translate 400ms linear(0, .45 15%, 1.08 35%, .97 55%, 1.01 75%, 1), display 150ms ease-out, overlay 150ms ease-out;
  transition-behavior: allow-discrete;
}

.og-dropdown-menu[hidden] {
  display: none;
  opacity: 0;
}

@starting-style {
  .og-dropdown-menu:not([hidden]) {
    opacity: 0;
    translate: 0 -4px;
  }
}

.og-dropdown-option {
  display: flex;
  align-items: center;
  gap: 8px;
  inline-size: 100%;
  min-block-size: 48px;
  padding-block: 8px;
  padding-inline: 8px;
  border-radius: 8px;
  background: transparent;
  color: var(--og-fg);
  outline: 1px solid transparent;
  transition: background-color 150ms ease-out;
}

.og-dropdown-option:hover {
  background: var(--og-hover-tint);
}

.og-dropdown-option-selected {
  --og-dot-ring: var(--og-modal-item-on);
  background: var(--og-modal-item-on);
}

.og-dropdown-check {
  display: inline-flex;
  align-items: center;
  color: var(--og-primary);
  margin-inline-start: auto;
  flex: none;
}

/* Avatars: 4px (sm) / 8px (md & lg) */
.og-avatar-wrap {
  position: relative;
  display: inline-flex;
  flex: none;
}

.og-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 32px;
  block-size: 32px;
  border-radius: 8px;
  overflow: hidden;
  font-weight: 700;
  font-size: 12px;
  color: #ffffff;
  background: #334155;
  flex: none;
}

.og-avatar-lg {
  inline-size: 48px;
  block-size: 48px;
  border-radius: 8px;
  font-size: 16px;
}

.og-avatar-sm {
  inline-size: 24px;
  block-size: 24px;
  border-radius: 4px;
  font-size: 12px;
}

.og-avatar-img {
  inline-size: 100%;
  block-size: 100%;
  object-fit: cover;
  display: block;
}

.og-avatar-emoji {
  font-size: 16px;
  line-height: 1;
}

.og-avatar-lg .og-avatar-emoji {
  font-size: 24px;
}

.og-avatar-status {
  position: absolute;
  inset-block-end: -2px;
  inset-inline-end: -2px;
  inline-size: 12px;
  block-size: 12px;
  border-radius: 9999px;
  border: 2px solid var(--og-dot-ring, var(--og-elevated));
}

.og-dot-ok {
  background: #16a34a;
}

.og-dot-warn {
  background: var(--og-dot-warn);
}

/* Borderless cards & sections */
.og-card {
  --og-dot-ring: var(--og-card);
  background: var(--og-card);
  border-radius: 12px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  outline: 1px solid transparent;
}

.og-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0;
}

.og-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.og-section-head .og-btn-sm {
  margin-inline-start: auto;
}

.og-section-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-inline-size: 0;
}

/* Interactive configurable rows (Paired chats + Who can ask) */
.og-row {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-block-size: 48px;
  padding-block: 8px;
  padding-inline: 16px;
  border-radius: 8px;
  background: var(--og-card);
  outline: 1px solid transparent;
  transition: background-color 150ms ease-out, box-shadow 200ms ease-out, translate 200ms ease-out;
  transition: background-color 150ms ease-out, box-shadow 200ms ease-out, translate 400ms linear(0, .45 15%, 1.08 35%, .97 55%, 1.01 75%, 1);
}

.og-row:hover,
.og-row:focus-within,
.og-row-lifted {
  background: var(--og-elevated);
  box-shadow: var(--og-shadow-md);
}

.og-row-col {
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}

.og-row-main {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  min-inline-size: 0;
  flex: 1;
}

.og-row-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-inline-size: 0;
  flex: 1;
}

.og-truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Calm read-only Active Thread rows (no hover lift, distinct from configurable rows) */
.og-thread-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding-block: 8px;
  padding-inline: 16px;
  border-radius: 8px;
  background: var(--og-card);
  outline: 1px solid transparent;
}

.og-thread-time {
  color: var(--og-muted-fg);
  font-size: 12px;
  font-weight: 400;
  line-height: 1.5;
  white-space: nowrap;
  flex: none;
}

.og-empty-search {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding-block: 8px;
  padding-inline: 16px;
  border-radius: 8px;
  background: var(--og-card);
  outline: 1px solid transparent;
}

/* Calm at rest, reveal on intent without reserving horizontal width against row titles */
.og-tools {
  position: absolute;
  inset-inline-end: 0;
  inset-block-start: 50%;
  display: flex;
  align-items: center;
  gap: 4px;
  padding-inline-start: 8px;
  border-radius: 8px;
  background: var(--og-elevated);
  --tool-from: 8px;
  opacity: 0;
  pointer-events: none;
  translate: var(--tool-from) -50%;
  transition: opacity 150ms ease-out, translate 200ms ease-out;
  transition: opacity 150ms ease-out, translate 500ms linear(0, .45 15%, 1.08 35%, .97 55%, 1.01 75%, 1);
}

.og-tools-inline {
  inset-inline-end: 8px;
}

.og-tools:dir(rtl) {
  --tool-from: -8px;
}

.og-row:hover .og-tools,
.og-row-lifted .og-tools {
  opacity: 1;
  pointer-events: auto;
  translate: 0 -50%;
}

.og-row:focus-within .og-tools {
  opacity: 1;
  pointer-events: auto;
  translate: 0 -50%;
  transition-duration: 0ms, 200ms;
}

@media (hover: none) {
  .og-tools,
  .og-tools-inline {
    position: static;
    opacity: 1;
    pointer-events: auto;
    translate: 0 0;
    background: transparent;
    padding-inline-start: 0;
    margin-inline-start: auto;
    flex: none;
  }
}

/* Inline undo state */
.og-undo-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-block: 8px;
  padding-inline: 16px;
  border-radius: 8px;
  background: var(--og-card);
  outline: 1px solid transparent;
}

.og-undo-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.og-strike {
  text-decoration: line-through;
  color: var(--og-muted-fg);
}

.og-progress-track {
  inline-size: 100%;
  block-size: 4px;
  border-radius: 9999px;
  background: color-mix(in srgb, var(--og-fg) 16%, transparent);
  overflow: hidden;
}

.og-progress-bar {
  block-size: 100%;
  inline-size: 100%;
  transform-origin: left center;
  scale: 1 1;
  background: var(--og-primary);
  border-radius: 9999px;
  transition: scale 150ms ease-out;
}

.og-progress-bar:dir(rtl) {
  transform-origin: right center;
}

/* Native <dialog> Connection settings popup (Modern Web Guidance) */
dialog.og-dialog {
  margin: auto;
  border: 0;
  padding: 0;
  inline-size: calc(100% - 16px);
  max-inline-size: 400px;
  max-block-size: min(88vh, 720px);
  background: transparent;
  color: var(--og-fg);
  overflow: visible;
  opacity: 0;
  scale: 0.97;
  transition: opacity 150ms ease-out, scale 200ms ease-out, display 150ms ease-out, overlay 150ms ease-out;
  transition: opacity 150ms ease-out, scale 400ms linear(0, .45 15%, 1.08 35%, .97 55%, 1.01 75%, 1), display 150ms ease-out, overlay 150ms ease-out;
  transition-behavior: allow-discrete;
}

dialog.og-dialog[open] {
  opacity: 1;
  scale: 1;
}

@starting-style {
  dialog.og-dialog[open] {
    opacity: 0;
    scale: 0.97;
  }
}

dialog.og-dialog[data-closing] {
  opacity: 0;
  scale: 0.97;
}

dialog.og-dialog:modal {
  overscroll-behavior: contain;
}

dialog.og-dialog::backdrop {
  background: var(--og-backdrop);
  overflow: hidden;
  overscroll-behavior: contain;
  opacity: 0;
  transition: opacity 150ms ease-out, display 150ms ease-out, overlay 150ms ease-out;
  transition-behavior: allow-discrete;
}

dialog.og-dialog[open]::backdrop {
  opacity: 1;
}

@starting-style {
  dialog.og-dialog[open]::backdrop {
    opacity: 0;
  }
}

dialog.og-dialog[data-closing]::backdrop {
  opacity: 0;
}

.og-dialog-card {
  --og-dot-ring: var(--og-floating);
  background:
    linear-gradient(var(--og-floating) 30%, transparent),
    linear-gradient(transparent, var(--og-floating) 70%) 0 100%,
    radial-gradient(farthest-side at 50% 0, var(--og-scroll-shadow), transparent),
    radial-gradient(farthest-side at 50% 100%, var(--og-scroll-shadow), transparent) 0 100%;
  background-color: var(--og-floating);
  background-repeat: no-repeat;
  background-size: 100% 32px, 100% 32px, 100% 12px, 100% 12px;
  background-attachment: local, local, scroll, scroll;
  border-radius: 16px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-block-size: min(88vh, 720px);
  overflow-y: auto;
  overscroll-behavior: contain;
  box-shadow: var(--og-shadow-xl);
  outline: 1px solid transparent;
}

.og-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.og-dialog-head {
  position: sticky;
  inset-block-start: -16px;
  z-index: 2;
  background: var(--og-floating);
  padding-block: 4px;
  margin-block-start: -4px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.og-dialog-section {
  background: transparent;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.og-modal-callout {
  background: var(--og-modal-item);
  border-radius: 8px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  outline: 1px solid transparent;
}

.og-card .og-modal-callout,
.og-card .og-how-to summary {
  background: var(--og-elevated);
}

.og-modal-callout .og-actions-end > .og-btn {
  flex: 1 1 auto;
}

.og-caps-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

/* Form controls */
.og-field-label {
  display: block;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--og-muted-fg);
}

.og-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  transform-origin: right center;
  opacity: 1;
  transition: opacity 150ms ease-out, scale 200ms ease-out;
  transition: opacity 150ms ease-out, scale 400ms linear(0, .45 15%, 1.08 35%, .97 55%, 1.01 75%, 1);
}

.og-input-row:dir(rtl) {
  transform-origin: left center;
}

@starting-style {
  .og-input-row {
    opacity: 0;
    scale: 0.92 1;
  }
}

.og-select-wrap {
  position: relative;
  display: flex;
  align-items: center;
  inline-size: 100%;
  flex: 1;
  min-inline-size: 0;
}

.og-input,
.og-select {
  inline-size: 100%;
  min-block-size: 44px;
  padding-block: 8px;
  padding-inline: 16px;
  border-radius: 8px;
  background: var(--og-bg);
  border: 1px solid var(--og-input-border);
  color: var(--og-fg);
  font-size: 14px;
  line-height: 1.5;
  outline: 1px solid transparent;
}

.og-input::placeholder {
  color: var(--og-muted-fg);
}

.og-select {
  appearance: none;
  padding-inline-end: 36px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.og-select-chev {
  position: absolute;
  inset-inline-end: 12px;
  pointer-events: none;
  color: var(--og-muted-fg);
  display: inline-flex;
}

.og-input-invalid {
  border-color: var(--og-err-fg);
}

.og-kv {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-block: 4px;
  font-size: 12px;
  line-height: 1.5;
}

.og-kv-value {
  font-size: 14px;
  font-weight: 500;
  color: var(--og-fg);
  text-align: end;
  min-inline-size: 0;
  overflow-wrap: anywhere;
}

.og-kv-route {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  min-inline-size: 0;
  flex: 0 1 auto;
  flex-wrap: wrap;
}

.og-empty {
  background: var(--og-card);
  border-radius: 12px;
  padding: 32px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 16px;
  outline: 1px solid transparent;
}

.og-how-to summary,
.og-probe-fold summary,
.og-space-fold summary {
  background: var(--og-card);
  border-radius: 8px;
  min-block-size: 44px;
  padding-block: 8px;
  padding-inline: 16px;
  font-size: 14px;
  font-weight: 600;
  color: var(--og-fg);
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  list-style: none;
  outline: 1px solid transparent;
  transition: background-color 150ms ease-out;
}

.og-space-fold summary {
  min-block-size: 32px;
  padding-block: 4px;
  padding-inline: 0;
  background: transparent;
  font-size: 12px;
  font-weight: 500;
  color: var(--og-muted-fg);
  justify-content: flex-start;
}

.og-probe-fold summary {
  background: var(--og-modal-item);
}

.og-how-to summary:hover,
.og-probe-fold summary:hover {
  background: var(--og-elevated);
}

.og-how-to summary::-webkit-details-marker,
.og-probe-fold summary::-webkit-details-marker,
.og-space-fold summary::-webkit-details-marker {
  display: none;
}

.og-fold-body {
  padding-block-start: 8px;
  padding-inline: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--og-muted-fg);
}

/* Integrated pairing code box with icon-only Copy button inside */
.og-code-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.og-code-box {
  flex: 1 1 140px;
  min-inline-size: 0;
  min-block-size: 44px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding-inline-start: 16px;
  padding-inline-end: 0;
  border-radius: 8px;
  background: var(--og-bg);
  border: 1px solid var(--og-input-border);
  font-family: var(--orca-font-mono, ui-monospace, Menlo, Consolas, monospace);
  font-weight: 700;
  letter-spacing: 0.08em;
  font-size: 14px;
}

/* Native radio tiles */
.og-radio-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.og-radio-group-row {
  flex-direction: row;
  flex-wrap: wrap;
}

.og-radio-group-row .og-radio {
  flex: 1 1 132px;
  padding: 8px;
  min-block-size: 44px;
  align-items: center;
}

.og-radio {
  --og-dot-ring: var(--og-elevated);
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-block-size: 48px;
  padding: 16px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: var(--og-elevated);
  outline: 1px solid transparent;
  cursor: pointer;
  transition: background-color 150ms ease-out, border-color 150ms ease-out;
}

.og-dialog-card .og-radio {
  background: var(--og-modal-item);
}

.og-radio:hover {
  border-color: var(--og-input-border);
}

.og-radio:has(:focus-visible) {
  outline: 2px solid var(--og-focus);
  outline-offset: 2px;
}

.og-radio-on,
.og-dialog-card .og-radio-on {
  background: var(--og-modal-item-on);
  border-color: var(--og-primary);
}

.og-radio-input {
  position: absolute;
  opacity: 0;
  inline-size: 1px;
  block-size: 1px;
  margin: 0;
}

.og-radio-dot {
  inline-size: 16px;
  block-size: 16px;
  border-radius: 9999px;
  border: 2px solid var(--og-input-border);
  margin-block-start: 2px;
  flex: none;
}

.og-radio-dot-on {
  border-color: var(--og-primary);
  box-shadow: inset 0 0 0 3px var(--og-modal-item-on), inset 0 0 0 7px var(--og-primary);
}

/* Native checkbox row */
.og-check-label {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-block-size: 44px;
  padding-block: 8px;
  cursor: pointer;
  font-size: 12px;
  line-height: 1.5;
  color: var(--og-fg);
}

.og-check-label input[type="checkbox"] {
  inline-size: 18px;
  block-size: 18px;
  margin-block: 2px 0;
  margin-inline: 0;
  flex: none;
  accent-color: var(--og-primary);
}

.og-actions-end {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.og-actions-between {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.og-stack-sm {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.og-stack-md {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.og-footer-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.og-footer {
  font-size: 12px;
  line-height: 1.5;
  color: var(--og-muted-fg);
}

.og-status-line {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--og-ok-fg);
  font-weight: 600;
  line-height: 1.5;
}

.og-jump-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--og-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
  min-block-size: 44px;
}

.og-step-pill {
  font-size: 12px;
  font-weight: 600;
  color: var(--og-muted-fg);
  white-space: nowrap;
}

.og-disconnect-zone {
  margin-block-start: 8px;
}

.og-spinner {
  inline-size: 16px;
  block-size: 16px;
  border-radius: 9999px;
  border: 2px solid color-mix(in srgb, var(--og-fg) 22%, transparent);
  border-block-start-color: var(--og-primary);
  flex: none;
}

.og-copy-fallback {
  background: var(--og-bg);
  border-radius: 8px;
  padding: 8px 16px;
  font-size: 12px;
  color: var(--og-muted-fg);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* Visible focus rings placed AFTER all reset/summary rules so equal specificity never hides them (CODEX-14). */
button:focus-visible,
summary:focus-visible,
.og-how-to summary:focus-visible,
.og-probe-fold summary:focus-visible,
.og-space-fold summary:focus-visible,
a:focus-visible,
select:focus-visible,
input:focus-visible,
[tabindex]:focus-visible {
  outline: 2px solid var(--og-focus);
  outline-offset: 2px;
}

@media (prefers-reduced-motion: no-preference) {
  .og-row:hover,
  .og-row:focus-within,
  .og-row-lifted {
    translate: 0 -1px;
  }

  .og-btn:active:not(:disabled),
  .og-icon-btn:active:not(:disabled),
  .og-bot-selector:active:not(:disabled),
  .og-dropdown-option:active:not(:disabled) {
    scale: 0.97;
  }

  .og-spinner {
    animation: og-spin 800ms linear infinite;
  }
}

@keyframes og-spin {
  to {
    rotate: 360deg;
  }
}

@media (prefers-reduced-motion: reduce) {
  .og-tools,
  .og-row-lifted,
  .og-row:hover,
  .og-row:focus-within,
  .og-dropdown-menu {
    translate: none;
  }

  .og-btn:active,
  .og-icon-btn:active,
  .og-bot-selector:active,
  .og-dropdown-option:active,
  dialog.og-dialog,
  .og-input-row {
    scale: none;
  }

  .og-progress-bar,
  .og-switch-thumb,
  .og-switch-track,
  .og-chevron,
  .og-disclosure-chev,
  .og-row {
    transition: none;
  }

  .og-tools {
    transition: opacity 100ms ease-out;
  }

  .og-btn,
  .og-icon-btn,
  .og-bot-selector,
  .og-dropdown-option,
  .og-input-row {
    transition: opacity 100ms ease-out, background-color 150ms ease-out, color 150ms ease-out;
  }

  dialog.og-dialog,
  dialog.og-dialog::backdrop,
  .og-dropdown-menu {
    transition: opacity 100ms ease-out, display 100ms ease-out, overlay 100ms ease-out;
    transition-behavior: allow-discrete;
  }
}

@media (forced-colors: active) {
  .og-row,
  .og-thread-row,
  .og-card,
  .og-dialog-card,
  .og-dropdown-menu,
  .og-switch-btn,
  .og-icon-btn,
  .og-icon-btn-add,
  .og-bot-selector,
  .og-empty,
  .og-empty-search,
  .og-undo-row,
  .og-modal-callout,
  .og-radio,
  .og-how-to summary,
  .og-probe-fold summary {
    outline-color: CanvasText;
  }

  .og-switch-track {
    border-color: CanvasText;
  }

  .og-switch-track-on {
    background: Highlight;
    border-color: Highlight;
  }

  .og-switch-thumb {
    background: ButtonText;
    border: 1px solid CanvasText;
  }

  .og-progress-bar {
    background: Highlight;
    border: 1px solid CanvasText;
  }

  .og-avatar-status {
    background: ButtonText;
    border-color: Canvas;
  }

  .og-dot-ok {
    background: Highlight;
  }

  .og-dropdown-option-selected,
  .og-radio-on {
    outline: 2px solid Highlight;
  }

  .og-radio-dot-on {
    position: relative;
    border-color: Highlight;
  }

  .og-radio-dot-on::after {
    content: "";
    position: absolute;
    inset: 2px;
    border-radius: 9999px;
    background: Highlight;
  }

  button:focus-visible,
  summary:focus-visible,
  .og-how-to summary:focus-visible,
  .og-probe-fold summary:focus-visible,
  .og-space-fold summary:focus-visible,
  a:focus-visible,
  select:focus-visible,
  input:focus-visible,
  [tabindex]:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: 2px;
  }
}
`;
