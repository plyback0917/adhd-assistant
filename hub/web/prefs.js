// Display settings kept on this device: theme, text size, motion. The same keys are read by the
// small script in index.html before the page draws, so there is no flash of the wrong theme.

const KEY = "app.prefs";
const DEFAULTS = { theme: "auto", text: "1", motion: "auto" };

export function read() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") };
  } catch {
    return { ...DEFAULTS };
  }
}

export function apply(p = read()) {
  const r = document.documentElement;
  if (p.theme === "auto") r.removeAttribute("data-theme");
  else r.setAttribute("data-theme", p.theme);
  r.setAttribute("data-text", p.text);
  if (p.motion === "auto") r.removeAttribute("data-motion");
  else r.setAttribute("data-motion", p.motion);
  // Keep the browser's bar colour in step with the page.
  const bg = getComputedStyle(r).getPropertyValue("--bg").trim();
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.setAttribute("content", bg || "#FAF9F6");
}

export function set(change) {
  const p = { ...read(), ...change };
  localStorage.setItem(KEY, JSON.stringify(p));
  apply(p);
  return p;
}

/** True when motion should be kept to a minimum (setting, or the system's when on Auto). */
export function reducedMotion() {
  const p = read();
  if (p.motion === "reduce") return true;
  if (p.motion === "full") return false;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => apply());
