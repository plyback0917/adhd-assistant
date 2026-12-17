import { cap, catColor, catLabel, dur, esc, hm, shortDay, sureness } from "../util.js";
import { alertsCard, planCard } from "./now.js";

// The day as a bar and a list, plus every guess so you can confirm or correct it. No scores.

let date = null; // YYYY-MM-DD, null = today
let data = null; // { timeline, guesses, summary }
let loading = false;
let fixing = null; // guess id with the correction box open
const hiddenRows = new Set();

const addDays = (d, n) => {
  const [y, m, dd] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
};

async function load(ctx) {
  const day = date ?? ctx.store.today?.day;
  if (!day) return;
  loading = true;
  ctx.store.emit();
  try {
    const [timeline, guesses, summary] = await Promise.all([
      ctx.api(`/activity/timeline?date=${day}`),
      ctx.api(`/guesses?date=${day}`),
      ctx.api(`/activity/summary?date=${day}`),
    ]);
    data = { day, timeline, guesses, summary };
  } catch (err) {
    ctx.reportError(err);
  } finally {
    loading = false;
    ctx.store.emit();
  }
}

/** Joins the timeline into readable rows: same app and site in a row become one, tiny ones are dropped. */
function rows(sessions) {
  const out = [];
  for (const s of sessions) {
    const kind = s.kind === "active" ? "active" : ["idle", "locked", "asleep"].includes(s.kind) ? "away" : s.kind;
    const key = kind === "active" ? `${s.app}|${s.domain ?? ""}` : kind;
    const last = out.at(-1);
    if (last && last.key === key && Date.parse(s.started_at) - Date.parse(last.ended_at) < 5 * 60_000) {
      last.ended_at = s.ended_at;
      last.seconds += s.seconds;
      if (s.title && s.seconds > (last.titleSeconds ?? 0)) {
        last.title = s.title;
        last.titleSeconds = s.seconds;
      }
      continue;
    }
    out.push({ ...s, kind, key, titleSeconds: s.seconds });
  }
  return out.filter((r) => (r.kind === "active" ? r.seconds >= 120 : r.kind === "untracked" ? false : r.seconds >= 600));
}

function rowText(r) {
  if (r.kind === "away") return { t: "Away from the Mac", sub: "" };
  if (r.kind === "private") return { t: "Private", sub: "Not recorded" };
  if (r.kind === "paused") return { t: "Paused", sub: "Not recorded" };
  const t = r.title || r.domain || r.app || "Mac";
  const sub = [catLabel(r.category), r.domain || r.app].filter(Boolean).join(" · ");
  return { t, sub };
}

export function render(store) {
  const today = store.today.day;
  const day = date ?? today;
  if ((!data || data.day !== day) && !loading) return `<p class="empty">Loading…</p>`;
  if (!data) return `<p class="empty">Loading…</p>`;
  const s = data.summary;
  const cats = (s.by_category ?? []).filter((c) => c.seconds >= 60);
  const bar = cats.map((c) => `<div style="flex-grow:${c.seconds};background:${catColor(c.category)}"></div>`).join("");
  const label = cats.map((c) => `${catLabel(c.category)} ${dur(c.seconds / 60)}`).join(", ");
  const list = rows(data.timeline.sessions).filter((r) => !hiddenRows.has(r.started_at));

  // Guesses are shown inside the hour they were made; unanswered ones with a question ask for a tap.
  const guesses = data.guesses.slice().reverse();
  const open = guesses.filter((g) => g.question && !g.answer && !store.hidden.questions.has(g.id));
  const answered = guesses.filter((g) => g.answer || store.hidden.questions.has(g.id)).slice(0, 8);

  const nav = `<div class="row base">
    <h1 style="margin:0;font-size:28px;font-weight:700">${day === today ? "Today so far" : esc(shortDay(`${day}T12:00:00Z`))}</h1>
    <span class="spacer"></span>
    <button class="btn plain small" type="button" data-action="day-prev" aria-label="Previous day">‹ Earlier</button>
    ${day !== today ? `<button class="btn plain small" type="button" data-action="day-next" aria-label="Next day">Later ›</button>` : ""}
  </div>`;

  return `<div class="grid">
    <div class="col">
      ${nav}
      <section class="card" aria-label="Day summary" style="gap:10px">
        ${cats.length ? `<div class="daybar" role="img" aria-label="${esc(label)}">${bar}</div>
        <div class="legend">${cats.map((c) => `<span><i style="background:${catColor(c.category)}"></i>${catLabel(c.category)} ${dur(c.seconds / 60)}</span>`).join("")}</div>` : `<p class="empty" style="margin:0">Nothing recorded${day === today ? " yet today" : ""}.</p>`}
        ${s.longest_focus ? `<div class="muted">Longest stretch on one thing: ${dur(s.longest_focus.minutes)}${s.longest_focus.app ? ` in ${esc(s.longest_focus.app)}` : ""}, from ${hm(s.longest_focus.started_at)}.</div>` : ""}
      </section>
      <div class="eyebrow" style="margin-top:4px">Timeline</div>
      <div class="timeline">
        ${list.length ? list.map(row).join("") : `<p class="empty">No activity to show.</p>`}
      </div>
      <p class="muted small">Raw text and speech are kept ${store.today.capture?.retention?.raw_hours ?? 48} h, this timeline ${store.today.capture?.retention?.activity_days ?? 30} days. "Forget" deletes that stretch for good.</p>
    </div>
    <div class="col">
      ${day === today ? todayCards(store) : ""}
      <section class="card" aria-label="Guesses to check">
        <h2>Is this right?</h2>
        ${open.length ? open.map(guessRow).join("") : `<p class="empty" style="margin:0">Nothing to check. I'll ask here when I'm unsure.</p>`}
      </section>
      ${answered.length ? `<section class="card" aria-label="Checked guesses"><h2>Checked</h2>
        ${answered.map((g) => `<div style="font-size:14px"><span class="muted">${hm(g.at)}</span> ${esc(g.activity)} <span class="muted">· ${esc(g.answer ?? "answered")}</span></div>`).join("")}
      </section>` : ""}
    </div>
  </div>`;
}

/** Today only: the plan, every heads-up (Now shows just one) and what got done. */
function todayCards(store) {
  const t = store.today;
  const h = store.hidden;
  const alerts = t.alerts.items.filter((a) => !h.alerts.has(a.id));
  const done = t.done_today ?? [];
  return `${planCard(t, h)}
    ${alerts.length ? alertsCard(alerts, t.alerts.more) : ""}
    <section class="card" aria-label="Done today" id="done-today">
      <h2>Done today</h2>
      ${
        done.length
          ? `<ul class="list done-list">${done
              .map((d) => `<li><span class="when">${hm(d.at)}</span><svg class="tick" viewBox="0 0 14 14" aria-hidden="true"><path d="M2.5 7.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span>${esc(cap(d.title))}</span></li>`)
              .join("")}</ul>`
          : `<p class="empty" style="margin:0">Steps and tasks you finish show up here. Small ones count.</p>`
      }
    </section>`;
}

function row(r) {
  const { t, sub } = rowText(r);
  const color = r.kind === "active" ? catColor(r.category) : "var(--c-other)";
  return `<div class="tl">
    <div class="when">${hm(r.started_at)}<br>${hm(r.ended_at)}</div>
    <span class="stripe" style="background:${color}" aria-hidden="true"></span>
    <div class="what"><div class="t">${esc(t)}</div><div class="muted small">${esc(sub)}${sub ? " · " : ""}${dur(r.seconds / 60)}</div></div>
    ${r.kind === "active" ? `<button class="btn plain small" type="button" data-action="forget-row" data-from="${esc(r.started_at)}" data-to="${esc(r.ended_at)}" aria-label="Forget ${esc(t)}">Forget</button>` : ""}
  </div>`;
}

function guessRow(g) {
  const open = fixing === g.id;
  return `<div class="tl ask" style="flex-direction:column;gap:8px">
    <div><span class="muted small">${hm(g.at)} · ${sureness(g.confidence)}</span><div style="font-weight:600;font-size:14px">${esc(cap(g.question || g.activity))}</div></div>
    ${
      open
        ? `<form class="row" data-form="fix" data-id="${g.id}"><label class="muted small" for="fix-${g.id}" style="width:100%">What were you actually doing?</label>
            <input type="text" id="fix-${g.id}" name="answer" maxlength="300" style="flex:1;min-width:160px" autocomplete="off">
            <button class="btn outline small" type="submit">Save</button></form>`
        : `<div class="row">
            <button class="btn outline small" type="button" data-action="day-answer" data-id="${g.id}" data-answer="yes">Yes</button>
            <button class="btn outline small" type="button" data-action="day-answer" data-id="${g.id}" data-answer="no">No</button>
            <button class="btn plain small" type="button" data-action="day-fix" data-id="${g.id}">Fix it…</button></div>`
    }
  </div>`;
}

export function onAction(action, el, ctx) {
  const id = Number(el.dataset.id);
  switch (action) {
    case "day-prev":
      date = addDays(date ?? ctx.store.today.day, -1);
      load(ctx);
      return true;
    case "day-next": {
      const next = addDays(date ?? ctx.store.today.day, 1);
      date = next >= ctx.store.today.day ? null : next;
      load(ctx);
      return true;
    }
    case "day-answer":
      answer(ctx, id, el.dataset.answer);
      return true;
    case "day-fix":
      fixing = id;
      ctx.store.emit();
      document.getElementById(`fix-${id}`)?.focus();
      return true;
    case "forget-row": {
      const { from, to } = el.dataset;
      ctx.later({
        label: "Forgetting that stretch",
        apply: () => hiddenRows.add(from),
        cancel: () => hiddenRows.delete(from),
        send: () => ctx.api(`/activity?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { method: "DELETE" }).then(() => load(ctx)),
      });
      return true;
    }
  }
  return false;
}

function answer(ctx, id, value) {
  fixing = null;
  ctx.act({
    label: "Thanks, noted",
    apply: () => ctx.store.hidden.questions.add(id),
    send: () => ctx.api(`/guesses/${id}/answer`, { method: "POST", body: { answer: value } }).then(() => load(ctx)),
    revert: {
      local: () => ctx.store.hidden.questions.delete(id),
      send: () => ctx.api(`/guesses/${id}/answer`, { method: "DELETE" }).then(() => load(ctx)),
    },
  });
}

export function mount(el, ctx) {
  load(ctx);
  const onSubmit = (e) => {
    const form = e.target.closest("[data-form=fix]");
    if (!form) return;
    e.preventDefault();
    const v = new FormData(form).get("answer")?.toString().trim();
    if (v) answer(ctx, Number(form.dataset.id), v);
  };
  el.addEventListener("submit", onSubmit);
  // Refresh the list every 2 minutes while it's open (today only).
  const t = setInterval(() => !date && fixing === null && load(ctx), 120_000);
  return () => {
    el.removeEventListener("submit", onSubmit);
    clearInterval(t);
  };
}
