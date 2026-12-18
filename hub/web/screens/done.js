import { cap, esc, hm, shortDay } from "../util.js";

// What got finished, and how the assistant knows: a QMplus submission, a receipt, a sent reply,
// a page it read. Each line can be undone. Questions it wasn't sure about wait quietly at the top.

let data = null; // GET /completions
let loading = false;
let failedAt = 0;
const hidden = new Set();
let ctxRef = null;

const SOURCE = {
  moodle: "QMplus",
  "gmail.receipt": "an email",
  "gmail.sent": "an email you sent",
  "whatsapp.sent": "a WhatsApp you sent",
  "imessage.sent": "a message you sent",
  "whatsapp": "WhatsApp",
  "imessage": "Messages",
  screen: "your screen",
  web: "a page it checked",
  calendar: "your calendar",
  steps: "your steps",
  checkin: "a check-in",
  manual: "you",
};
const sourceLabel = (s) => SOURCE[s] ?? s;

async function load(ctx) {
  loading = true;
  try {
    data = await ctx.api("/completions?days=14");
  } catch (err) {
    failedAt = Date.now();
    ctx.reportError(err);
  } finally {
    loading = false;
    ctx.store.emit();
  }
}

function dayKey(iso, tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

function line(c) {
  const because = `${sourceLabel(c.source)}${c.quote ? `: “${esc(c.quote)}”` : ""}`;
  return `<div class="tl"><div class="what" style="flex:1">
      <div class="t">${esc(cap(c.title || "A task"))}</div>
      <div class="muted small">${hm(c.at)} · Because of ${because}${c.url && /^https?:/.test(c.url) ? ` · <a href="${esc(c.url)}" target="_blank" rel="noopener">Open</a>` : ""}</div>
    </div>
    <button class="btn plain small" style="flex:none" type="button" data-action="done-undo" data-id="${c.id}" aria-label="Undo: ${esc(c.title)} isn't done">Undo</button></div>`;
}

function check(c) {
  return `<div class="tl"><div class="what" style="flex:1">
      <div class="t">Did you finish ${esc(c.title || "this")}?</div>
      <div class="muted small">Saw ${sourceLabel(c.source)}${c.quote ? `: “${esc(c.quote)}”` : ""}</div></div>
    <button class="btn outline small" style="flex:none" type="button" data-action="done-yes" data-id="${c.id}">Yes</button>
    <button class="btn plain small" style="flex:none" type="button" data-action="done-no" data-id="${c.id}">Not yet</button></div>`;
}

export function render(store) {
  if (!data) {
    if (!loading && ctxRef && Date.now() - failedAt > 30_000) queueMicrotask(() => load(ctxRef));
    return `<p class="empty">Loading…</p>`;
  }
  const tz = store.today?.timezone;
  const checks = data.check.filter((c) => !hidden.has(c.id));
  const done = data.done.filter((c) => !hidden.has(c.id));
  const days = new Map();
  for (const c of done) {
    const k = dayKey(c.at, tz);
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(c);
  }
  const today = store.today?.day;
  return `<div class="narrow">
    ${
      checks.length
        ? `<section class="card ask" aria-label="Check these"><h2 style="margin:0">Check these</h2>
            <p class="muted small" style="margin:4px 0 0">It found a sign these might be finished but wasn't sure.</p>${checks.map(check).join("")}</section>`
        : ""
    }
    <section class="card" aria-label="Finished">
      <h2 style="margin:0">Finished</h2>
      ${
        days.size
          ? [...days.entries()]
              .map(([k, list]) => `<h3 class="small muted" style="margin:14px 0 0">${k === today ? "Today" : esc(shortDay(`${k}T12:00:00Z`))}</h3>${list.map(line).join("")}`)
              .join("")
          : `<p class="muted">When the assistant sees something is done (a submission on QMplus, a receipt, a reply you sent), it ticks it off here and says how it knows.</p>`
      }
    </section>
  </div>`;
}

export function onAction(action, el, ctx) {
  const id = Number(el.dataset.id);
  switch (action) {
    case "done-undo":
      ctx.act({
        label: "Back on your list",
        apply: () => hidden.add(id),
        send: () => ctx.api(`/completions/${id}/undo`, { method: "POST" }).then(() => load(ctx)),
      });
      return true;
    case "done-yes":
    case "done-no": {
      const yes = action === "done-yes";
      ctx.act({
        label: yes ? "Ticked off" : "Kept on your list",
        apply: () => {
          hidden.add(id);
          if (ctx.store.today?.done_checks) ctx.store.today.done_checks = ctx.store.today.done_checks.filter((c) => c.id !== id);
        },
        send: () => ctx.api(`/completions/${id}/answer`, { method: "POST", body: { answer: yes ? "yes" : "no" } }).then(() => load(ctx)),
      });
      return true;
    }
  }
  return false;
}

export function mount(_el, ctx) {
  ctxRef = ctx;
  load(ctx);
  return () => {
    ctxRef = null;
  };
}
