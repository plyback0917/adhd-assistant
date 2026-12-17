import { esc } from "../util.js";
import { cancel, item, loadStatus, pendingBlock, setup, start } from "../setup.js";

// First run on the Mac: a few calm steps, one button each, and "Skip for now" on every one.
// Steps already connected are skipped, and each moves on by itself once its sign-in finishes.

const STEPS = [
  {
    id: "google",
    title: "Connect Google",
    text: "So the assistant can see your mail, calendar, files, contacts and tasks. Read-only: it can't send, change or delete anything.",
    hint: "Google will warn that the app isn't verified (it's your own copy). Choose Advanced, then Continue.",
  },
  {
    id: "moodle",
    title: "Connect QMplus",
    text: "So it knows your courses, assignments and deadlines. Sign in with your university account in the window that opens.",
  },
  {
    id: "perm.accessibility",
    title: "Let it see what you're working on",
    text: "Accessibility lets the assistant read window titles and text on screen, so it knows where you left off. It stays on this Mac.",
  },
  {
    id: "perm.fulldisk",
    title: "Let it read Messages and Notes",
    text: "Full Disk Access lets it spot plans and promises in Messages, Notes and Safari history. Nothing leaves this Mac.",
  },
  {
    id: "tailscale",
    title: "Put it on your iPhone",
    text: "Tailscale is a free app that lets your phone reach this Mac privately. Install it on both, sign in, then tap Turn on.",
  },
  {
    id: "phone",
    title: "Scan with your iPhone",
    text: "Show the code, point your iPhone's camera at it, and add the page to your Home Screen.",
  },
];

const skipped = new Set();

/**
 * Steps that apply here. Accessibility shows as "not yet known" until the Mac app reports it;
 * the iPhone code waits for Tailscale (so it is skipped with it).
 */
function steps() {
  return STEPS.filter((s) => {
    const it = item(s.id);
    if (!it) return false;
    if (s.id === "phone") return !skipped.has("tailscale");
    return it.state !== "unavailable" || s.id === "perm.accessibility";
  });
}

function current() {
  const list = steps();
  const step = list.find((s) => item(s.id)?.state !== "connected" && !skipped.has(s.id)) ?? null;
  return { list, step };
}

function render() {
  if (!setup.status) return `<div class="onboard"><p class="empty">Loading…</p></div>`;
  const { list, step } = current();
  if (!step) {
    return `<div class="onboard">
      <div class="eyebrow">All set</div>
      <h1 class="focus-title">You're done</h1>
      <p class="muted">The assistant is getting to know you in the background. Anything you skipped is under Connections, one tap each.</p>
      <div><button class="btn primary" type="button" data-action="onboard-finish">Open the assistant</button></div>
    </div>`;
  }
  const it = item(step.id);
  const n = list.indexOf(step) + 1;
  return `<div class="onboard">
    <div class="eyebrow">Step ${n} of ${list.length}</div>
    <h1 class="focus-title">${esc(step.title)}</h1>
    <p>${esc(step.text)}</p>
    ${step.hint && setup.pending?.id !== step.id ? `<p class="muted">${esc(step.hint)}</p>` : ""}
    ${pendingBlock(step.id)}
    <div class="row">
      ${it?.action ? `<button class="btn primary" type="button" data-action="onboard-start" data-id="${esc(step.id)}" ${setup.pending?.kind === "busy" ? "disabled" : ""}>${esc(it.action.label)}</button>` : ""}
      <button class="btn plain" type="button" data-action="onboard-skip" data-id="${esc(step.id)}">Skip for now</button>
    </div>
  </div>`;
}

/** Shows the first-run steps in `el` until they're finished or skipped, then calls onDone. */
export function mountOnboarding(el, ctx, onDone) {
  const draw = () => (el.innerHTML = render());
  const off = setup.subscribe(draw);
  draw();
  loadStatus(true);
  const t = setInterval(() => document.visibilityState === "visible" && loadStatus(), 5000);
  const finish = async () => {
    off();
    clearInterval(t);
    el.removeEventListener("click", onClick);
    cancel();
    await ctx.api("/setup/onboarded", { method: "POST" }).catch(() => {});
    onDone();
  };
  const onClick = (e) => {
    const b = e.target.closest("[data-action]");
    if (!b) return;
    e.stopPropagation();
    const a = b.dataset.action;
    if (a === "onboard-start") start(b.dataset.id).catch(ctx.reportError);
    else if (a === "onboard-skip") {
      skipped.add(b.dataset.id);
      cancel();
    } else if (a === "onboard-finish") finish();
  };
  el.addEventListener("click", onClick);
}
