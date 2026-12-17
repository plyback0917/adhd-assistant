import * as prefs from "../prefs.js";

// Display: theme, text size and motion, kept on this device. Changes apply at once.

const OPTIONS = {
  theme: [
    ["auto", "Match system"],
    ["light", "Light"],
    ["dark", "Dark"],
  ],
  text: [
    ["1", "Standard"],
    ["2", "Larger"],
    ["3", "Largest"],
  ],
  motion: [
    ["auto", "Match system"],
    ["reduce", "Less motion"],
    ["full", "Normal"],
  ],
};

export function render() {
  const p = prefs.read();
  const seg = (name, label) =>
    `<div class="seg" role="group" aria-label="${label}">${OPTIONS[name]
      .map(([v, l]) => `<button type="button" data-action="pref" data-name="${name}" data-v="${v}" aria-pressed="${p[name] === v}" data-key="pref-${name}-${v}">${l}</button>`)
      .join("")}</div>`;
  return `<div class="narrow" style="gap:16px">
    <h1 style="margin:0;font-size:28px;font-weight:700">Display</h1>
    <section class="card" aria-label="Display settings">
      <div class="setting"><div class="what"><b>Theme</b><span class="muted">Dark is easier late at night.</span></div>${seg("theme", "Theme")}</div>
      <div class="setting"><div class="what"><b>Text size</b><span class="muted">Makes everything bigger, buttons too.</span></div>${seg("text", "Text size")}</div>
      <div class="setting"><div class="what"><b>Motion</b><span class="muted">Less motion turns off slides and fades.</span></div>${seg("motion", "Motion")}</div>
    </section>
    <p class="muted" style="margin:0 4px">These settings are kept on this device only.</p>
  </div>`;
}

export function onAction(action, el, ctx) {
  if (action !== "pref") return false;
  prefs.set({ [el.dataset.name]: el.dataset.v });
  ctx.store.emit();
  return true;
}
