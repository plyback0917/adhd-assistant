import { cap, dur, esc, hm, shortDay } from "../util.js";

// Life memory: ask about your past, the day as memory bubbles, promises, and people.

let date = null; // YYYY-MM-DD, null = today
let day = null; // GET /memory/day
let people = [];
let promises = [];
let status = null;
let ask = null; // { q, loading, result }
let loading = false;
let draft = { q: "", note: "" }; // typed text survives redraws
const hidden = new Set();
let ctxRef = null;
let failedAt = 0;

const addDays = (d, n) => {
  const [y, m, dd] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
};

async function load(ctx) {
  const d = date ?? ctx.store.today?.day;
  if (!d) return;
  loading = true;
  ctx.store.emit();
  try {
    [day, people, promises, status] = await Promise.all([
      ctx.api(`/memory/day?date=${d}`),
      ctx.api(`/memory/entities?kind=person&limit=12`),
      ctx.api(`/commitments?status=open`),
      ctx.api(`/memory/status`),
    ]);
  } catch (err) {
    failedAt = Date.now();
    ctx.reportError(err);
  } finally {
    loading = false;
    ctx.store.emit();
  }
}

async function recall(ctx, q) {
  ask = { q, loading: true, result: null };
  ctx.store.emit();
  try {
    ask = { q, loading: false, result: await ctx.api("/memory/recall", { method: "POST", body: { q } }) };
  } catch (err) {
    ask = null;
    ctx.reportError(err);
  }
  ctx.store.emit();
}

function askCard() {
  const r = ask?.result;
  const cites = r ? (r.citations.length ? r.citations : r.results.slice(0, 4)) : [];
  return `<section class="card" aria-label="Ask your memory">
    <form class="row" data-form="mem-ask">
      <label class="sr-only" for="mem-q">Ask your memory</label>
      <input type="search" id="mem-q" name="q" maxlength="300" style="flex:1;min-width:180px" autocomplete="off" data-key="mem-q"
        placeholder="What did I say about…? Where did I leave off on…?" value="${esc(draft.q)}">
      <button class="btn primary small" type="submit">Ask</button>
    </form>
    ${ask?.loading ? `<p class="muted">Thinking…</p>` : ""}
    ${r ? `<p style="margin:8px 0 4px;font-size:15px">${esc(r.answer ?? "Here's what I found:")}</p>` : ""}
    ${cites
      .map(
        (c) => `<div class="tl"><div class="what"><div class="t">${esc(c.title)}</div>
          <div class="muted small">${esc(shortDay(c.at))} ${esc(hm(c.at))}${c.place ? ` · ${esc(c.place)}` : ""} · ${esc(c.snippet.slice(0, 160))}</div></div></div>`,
      )
      .join("")}
  </section>`;
}

function bubble(e) {
  const mins = (Date.parse(e.ended_at) - Date.parse(e.started_at)) / 60000;
  const meta = [`${hm(e.started_at)}${mins >= 1 ? `, ${dur(mins)}` : ""}`, e.place, e.people.length ? `with ${e.people.join(", ")}` : null]
    .filter(Boolean)
    .join(" · ");
  return `<div class="tl" style="flex-direction:column;align-items:stretch;gap:4px">
    <div class="row"><div class="what" style="flex:1"><div class="t">${e.pinned ? "★ " : ""}${esc(e.title)}</div>
      <div class="muted small">${esc(meta)}${e.status === "pending" ? " · details coming when the Mac is idle" : ""}</div></div>
      <button class="btn plain small" style="flex:none" type="button" data-action="mem-pin" data-id="${e.id}" data-pinned="${e.pinned ? 1 : 0}">${e.pinned ? "Unpin" : "Keep"}</button>
      <button class="btn plain small" style="flex:none" type="button" data-action="mem-forget" data-id="${e.id}" aria-label="Forget ${esc(e.title)}">Forget</button></div>
    ${e.summary ? `<div class="small">${esc(e.summary)}</div>` : ""}
    ${e.left_off ? `<div class="small muted">Left off: ${esc(e.left_off)}</div>` : ""}
    ${e.facts.length ? `<ul class="small" style="margin:2px 0 0 18px;padding:0">${e.facts.map((f) => `<li>${esc(f.text)}</li>`).join("")}</ul>` : ""}
  </div>`;
}

export function render(store) {
  const today = store.today.day;
  const d = date ?? today;
  if (!day || day.date !== d) {
    // The app may only know "today" after this screen mounted: load as soon as it does.
    if (!loading && ctxRef && Date.now() - failedAt > 30_000) queueMicrotask(() => load(ctxRef));
    return `${askCard()}<p class="empty">Loading…</p>`;
  }
  const eps = day.episodes.filter((e) => !hidden.has(e.id)).slice().reverse();
  const open = promises.filter((c) => !hidden.has(`c${c.id}`));
  return `${askCard()}
  <div class="grid">
    <div class="col">
      <section class="card" aria-label="Memories">
        <div class="row base"><h2 style="margin:0;flex:1">${d === today ? "Today" : esc(shortDay(`${d}T12:00:00Z`))}</h2>
          <button class="btn plain small" type="button" data-action="mem-prev" aria-label="Previous day">‹</button>
          <button class="btn plain small" type="button" data-action="mem-next" aria-label="Next day" ${d === today ? "disabled" : ""}>›</button></div>
        ${eps.length ? eps.map(bubble).join("") : `<p class="muted">Nothing remembered for this day yet. Memories appear about 15 minutes after each stretch of activity.</p>`}
      </section>
    </div>
    <div class="col">
      <section class="card" aria-label="Things you said you'd do">
        <h2 style="margin:0">Things you said you'd do</h2>
        ${
          open.length
            ? open
                .slice(0, 12)
                .map(
                  (c) => `<div class="tl"><div class="what" style="flex:1"><div class="t">${esc(cap(c.text))}</div>
                    <div class="muted small">${c.direction === "asked" ? `asked${c.who ? ` by ${esc(c.who)}` : ""}` : `you said${c.who ? `, to ${esc(c.who)}` : ""}`} · ${esc(shortDay(c.said_at))}</div></div>
                    <button class="btn outline small" style="flex:none" type="button" data-action="mem-done" data-id="${c.id}">Done</button></div>`,
                )
                .join("")
            : `<p class="muted">No open promises.</p>`
        }
      </section>
      <section class="card" aria-label="People">
        <h2 style="margin:0">People</h2>
        ${people.length ? `<p class="small">${people.map((p) => `<button class="btn plain small" type="button" data-action="mem-person" data-name="${esc(p.name)}">${esc(p.name)}</button>`).join(" ")}</p>` : `<p class="muted">People you talk about or meet show up here.</p>`}
      </section>
      <section class="card" aria-label="Remember something">
        <form class="row" data-form="mem-note"><label class="sr-only" for="mem-note">Remember something</label>
          <input type="text" id="mem-note" name="text" maxlength="2000" style="flex:1;min-width:160px" autocomplete="off" data-key="mem-note" placeholder="Remember that…" value="${esc(draft.note)}">
          <button class="btn outline small" type="submit">Save</button></form>
        ${status ? `<p class="muted small" style="margin:6px 0 0">${status.docs} memories · search: ${esc(status.search)}</p>` : ""}
      </section>
    </div>
  </div>`;
}

export function onAction(action, el, ctx) {
  const id = Number(el.dataset.id);
  switch (action) {
    case "mem-prev":
      date = addDays(date ?? ctx.store.today.day, -1);
      load(ctx);
      return true;
    case "mem-next": {
      const next = addDays(date ?? ctx.store.today.day, 1);
      date = next >= ctx.store.today.day ? null : next;
      load(ctx);
      return true;
    }
    case "mem-pin":
      ctx.act({ label: el.dataset.pinned === "1" ? "Unpinned" : "Kept forever", send: () => ctx.api(`/memory/episodes/${id}`, { method: "PATCH", body: { pinned: el.dataset.pinned !== "1" } }).then(() => load(ctx)) });
      return true;
    case "mem-forget":
      ctx.later({
        label: "Forgetting that memory",
        apply: () => hidden.add(id),
        cancel: () => hidden.delete(id),
        send: () => ctx.api(`/memory/episodes/${id}`, { method: "DELETE" }).then(() => load(ctx)),
      });
      return true;
    case "mem-done":
      ctx.act({
        label: "Marked done",
        apply: () => hidden.add(`c${id}`),
        send: () => ctx.api(`/commitments/${id}/done`, { method: "POST" }).then(() => load(ctx)),
      });
      return true;
    case "mem-person":
      recall(ctx, `What do I know about ${el.dataset.name}?`);
      return true;
  }
  return false;
}

export function mount(el, ctx) {
  ctxRef = ctx;
  load(ctx);
  const onSubmit = (e) => {
    const form = e.target.closest("[data-form]");
    if (!form || !form.dataset.form.startsWith("mem-")) return;
    e.preventDefault();
    const data = new FormData(form);
    if (form.dataset.form === "mem-ask") {
      const q = data.get("q")?.toString().trim();
      if (q) recall(ctx, q);
    } else {
      const text = data.get("text")?.toString().trim();
      if (!text) return;
      form.reset();
      draft.note = "";
      ctx.act({ label: "Remembered", send: () => ctx.api("/memory", { method: "POST", body: { text } }).then(() => load(ctx)) });
    }
  };
  const onInput = (e) => {
    if (e.target.id === "mem-q") draft.q = e.target.value;
    if (e.target.id === "mem-note") draft.note = e.target.value;
  };
  el.addEventListener("submit", onSubmit);
  el.addEventListener("input", onInput);
  const t = setInterval(() => !date && !ask?.loading && load(ctx), 120_000);
  return () => {
    el.removeEventListener("submit", onSubmit);
    el.removeEventListener("input", onInput);
    clearInterval(t);
    ctxRef = null;
  };
}
