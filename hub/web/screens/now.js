import { inMacApp, pendingBlock, start as startSetup } from "../setup.js";
import { cap, catColor, catLabel, dueText, dur, esc, hm, shortDay, sureness } from "../util.js";
import { bar, disc } from "../timer.js";
import * as feedback from "../feedback.js";
import * as work from "./work.js";

// The first screen, cut to three things: the one focus, the next thing in time, and one heads-up.
// Everything else (the plan, the rest of the alerts, the day so far) lives in Day.

let otherOpenFor = null; // question id whose "Something else" box is open

export function render(store, ctx) {
  const t = store.today;
  // A running "Work with me" or focus block takes over the screen.
  if (t.session) return work.render(store, ctx);
  const h = store.hidden;
  const questions = t.questions.filter((q) => !h.questions.has(q.id));
  // A sign-in that needs redoing gets its own card, so its alert isn't listed twice.
  const reconnecting = store.setup?.items?.some((i) => i.state === "reconnect");
  const alerts = t.alerts.items.filter((a) => !h.alerts.has(a.id) && !(reconnecting && a.kind === "auth"));
  const done = t.done_today ?? [];
  return `
  <div class="narrow">
    <div class="col">
      ${reconnectCard(store.setup)}
      ${bootstrapCard(store.bootstrap)}
      ${focusCard(t, h)}
    </div>
    ${nextRow(t)}
    ${alerts.length ? headsUp(alerts, alerts.length - 1 + t.alerts.more) : ""}
    ${questions.length ? `<div style="margin-top:16px">${questionCard(questions[0])}</div>` : doneCheckCard(t.done_checks?.[0])}
    <div class="nowfoot">
      <button class="linkbtn ink" type="button" data-tab="day" data-key="done-today">${TICK}Done today: ${done.length}</button>
      <span class="spacer"></span>
      <button class="linkbtn" type="button" data-action="forget-15" data-key="forget-15">Forget the last 15 min</button>
    </div>
    <p class="muted small" style="margin:4px 4px 0">Nothing is sent or paid without your tap.</p>
  </div>`;
}

const TICK = `<svg class="tick" viewBox="0 0 14 14" aria-hidden="true"><path d="M2.5 7.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const PEOPLE = `<svg class="wwm-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="5.5" cy="5" r="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="11" cy="5" r="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M1.5 14c0-2.5 1.8-4 4-4s4 1.5 4 4M8.5 11c.6-.7 1.5-1 2.5-1 2.2 0 3.5 1.5 3.5 4" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`;

/**
 * The block the focus timer shows: up to the time to leave (or join) for the next thing, or the end
 * of the planned slot. The disc is a 60-minute face, like a kitchen timer.
 */
function block(t, b) {
  const nowMs = Date.parse(t.now);
  const ends = [];
  if (t.transition && t.transition.minutes_to_leave > 0) ends.push({ at: Date.parse(t.transition.leave_by), why: t.transition.online ? "join" : "leave" });
  if (b?.slot?.now && b.slot.ends_at) ends.push({ at: Date.parse(b.slot.ends_at), why: "slot" });
  const e = ends.filter((x) => x.at > nowMs).sort((a, z) => a.at - z.at)[0];
  if (!e) return null;
  const left = Math.round((e.at - nowMs) / 60000);
  if (left > 180) return null;
  return { left, until: new Date(e.at).toISOString(), why: e.why };
}

function timerBlock(t, b) {
  const k = block(t, b);
  if (!k) return { disc: "", bar: "" };
  const label = `${dur(k.left)} left, until ${hm(k.until)}`;
  return {
    disc: `<div class="disc-col">${disc(96, Math.min(k.left, 60), 60, label)}<div>${dur(k.left)} left<br>until ${hm(k.until)}</div></div>`,
    bar: `<div class="timeline-bar">${bar(Math.min(k.left, 60), 60, label)}<div class="muted small">${label}</div></div>`,
  };
}

function doingLine(t) {
  const g = t.guess;
  const c = t.current;
  if (t.capture && !t.capture.recording) return `<span>Watching is paused, so I'm not guessing.</span>`;
  if (!g && !c) return `<span>I haven't seen you on the Mac in the last few minutes.</span>`;
  const what = g ? esc(g.activity) : `using ${esc(c.app ?? "the Mac")}`;
  const mins = c && c.minutes >= 2 ? `, for ${dur(c.minutes)}` : "";
  const pill = g ? `<span class="pill ${g.confidence < 0.6 ? "unsure" : ""}">${sureness(g.confidence)}</span>` : "";
  return `<span>You seem to be ${what}${mins}</span>${pill}`;
}

function focusCard(t, hidden) {
  const f = t.focus && !hidden.tasks.has(t.focus.id) ? t.focus : null;
  if (!f) {
    return `<section class="card focus" aria-label="Focus">
      <div class="muted">${doingLine(t)}</div>
      <div><div class="eyebrow">Focus</div><h1 class="focus-title">Nothing pressing right now</h1></div>
      <p class="muted" style="margin:0">No open tasks with a deadline. New ones appear here by themselves when they turn up in your mail, QMplus or messages.</p>
      <div class="row"><span class="spacer"></span><button class="btn outline" type="button" data-action="work-open" data-key="work-open">${PEOPLE}Work with me</button></div>
    </section>`;
  }
  const r = f.resume;
  const tabs = (r?.context ?? []).filter((u) => /^https?:\/\//.test(u)).slice(0, 8);
  const where = r
    ? [r.document && r.location ? `${r.document}, ${r.location}` : r.location || r.document, r.progress].filter(Boolean).join(". ")
    : "";
  const b = f.breakdown && f.breakdown.steps_total ? f.breakdown : null;
  const s = b?.step ?? null;
  const step = s ? "" : f.first_step || (r?.summary && !where ? r.summary : "");
  const why = { doing: "", plan: "first on today's plan", due: "most important now" }[f.why] ?? "";
  const doneBtn = (filled) =>
    `<button class="btn ${filled ? "primary" : "plain"}" type="button" data-action="task-done" data-id="${f.id}" data-key="done">Mark done</button>`;
  // One filled button. With steps: opening the thing is the 2-minute starter, after that it's "Done step".
  let primary;
  let open = "";
  if (s && !b.all_done && !(s.starter && b.step_index === 1 && (tabs.length || f.url))) {
    primary = `<button class="btn primary" type="button" data-action="step-done" data-id="${f.id}" data-n="${b.step_index}" data-key="step-done">Done step</button>`;
    if (tabs.length) open = `<button class="btn plain" type="button" data-action="resume-tabs" data-key="resume">Reopen my tabs</button>`;
    else if (f.url) open = `<a class="btn plain" href="${esc(f.url)}" target="_blank" rel="noopener">Open it</a>`;
  } else if (b?.all_done) primary = doneBtn(true);
  else if (tabs.length) primary = `<button class="btn primary" type="button" data-action="resume-tabs" data-id="${f.id}" data-starter="${s ? 1 : 0}" data-key="resume">Resume where I left off</button>`;
  else if (f.url) primary = `<a class="btn primary" href="${esc(f.url)}" target="_blank" rel="noopener" data-action="open-starter" data-id="${f.id}" data-starter="${s ? 1 : 0}">Open it</a>`;
  else primary = doneBtn(true);
  const secondary = [
    open,
    s && !b.all_done && !s.atomic ? `<button class="btn plain" type="button" data-action="step-split" data-id="${f.id}" data-n="${b.step_index}" data-key="step-split">Too big</button>` : "",
    s && !b.all_done ? `<button class="btn plain" type="button" data-action="step-stuck" data-id="${f.id}" data-key="step-stuck">Stuck</button>` : "",
    !b && (tabs.length || f.url) ? doneBtn(false) : "",
    `<button class="btn plain" type="button" data-action="not-now" data-id="${f.id}" data-key="not-now">Not now</button>`,
  ].join("");
  const timer = timerBlock(t, b);
  const well = s
    ? stepBlock(b, s)
    : b?.all_done
      ? `<div class="step"><div class="big">Every step is done. Mark it done when it's handed in.</div></div>`
      : step
        ? `<div class="step"><div class="eyebrow">Next small step</div><div class="big">${esc(cap(step))}</div></div>`
        : "";
  return `<section class="card focus" aria-label="Focus">
    <div class="muted">${doingLine(t)}</div>
    <div>
      <div class="eyebrow">Focus${why ? ` · ${why}` : ""}</div>
      <h1 class="focus-title">${esc(f.title)}</h1>
      ${f.due_at ? `<div class="due">${esc(dueText(f.due_at, new Date(t.now)))}${b?.start_by?.label ? ` · ${esc(b.start_by.label)}` : ""}</div>` : ""}
    </div>
    ${well || timer.disc ? `<div class="focus-mid">${timer.disc}${well}</div>` : ""}
    ${timer.bar}
    ${where || r?.summary ? `<div class="muted">Left off at ${esc(where || r.summary)}${tabs.length ? ` · ${tabs.length} tab${tabs.length > 1 ? "s" : ""}` : ""}</div>` : ""}
    ${b?.hint === "ask" ? `<div class="muted">Might be quicker to ask someone: office hours or a course mate.</div>` : ""}
    <div class="row" style="gap:4px">${primary}${secondary}<span class="spacer"></span>
      <button class="btn outline" type="button" data-action="work-open" data-id="${f.id}" data-key="work-open" style="flex:none">${PEOPLE}Work with me</button></div>
    ${b ? allSteps(b, f.id) : ""}
  </section>`;
}

function stepBlock(b, s) {
  const pct = Math.round((100 * b.steps_done) / b.steps_total);
  return `<div class="step">
      <div class="eyebrow">Step ${b.step_index} of ${b.steps_total} · about ${dur(s.minutes)}</div>
      <div class="big">${esc(cap(s.text))}</div>
      <div class="muted">Done when: ${esc(s.done_when)}</div>
      ${b.slot?.label ? `<div class="timebar" style="margin-top:2px">${esc(b.slot.label)}</div>` : ""}
      <div class="progress" style="margin-top:8px" role="img" aria-label="${b.steps_done} of ${b.steps_total} steps done"><div style="width:${Math.max(2, pct)}%"></div></div>
    </div>`;
}

function allSteps(b, id) {
  const left = dur(b.estimate.buffered_left);
  return `<details class="steps-all">
      <summary class="muted small">All steps · about ${left} left, with a buffer${b.personalising ? " · tailoring to the brief" : ""}</summary>
      <ol class="list" style="gap:4px;margin:8px 0 0 18px;padding:0">
        ${b.steps.map((x) => `<li style="font-size:14px${x.done_at ? ";color:var(--text2)" : ""}">${x.done_at ? "✓ " : ""}${esc(x.text)} <span class="muted small">${dur(x.minutes)}</span></li>`).join("")}
      </ol>
      ${b.materials.length ? `<div style="margin-top:10px;font-weight:600;font-size:14px">What you need</div><ul class="list" style="gap:2px;margin:4px 0 0 18px;padding:0">${b.materials.map((m) => `<li style="font-size:14px">${esc(m)}</li>`).join("")}</ul>` : ""}
      ${b.done_criteria.length ? `<div style="margin-top:10px;font-weight:600;font-size:14px">Done means</div><ul class="list" style="gap:2px;margin:4px 0 0 18px;padding:0">${b.done_criteria.map((m) => `<li style="font-size:14px">${esc(m)}</li>`).join("")}</ul>` : ""}
      <div style="margin-top:8px"><button class="btn plain small" type="button" data-action="task-done" data-id="${id}" style="padding-left:0">Mark whole task done</button></div>
    </details>`;
}

/** The next thing in time, counted down to when to leave (or join), not to when it starts. */
function nextRow(t) {
  const on = t.now_on;
  const tr = t.transition;
  const n = t.next;
  if (on && on.ends_at && (!tr || Date.parse(tr.starts_at) > Date.parse(on.ends_at))) {
    const left = (Date.parse(on.ends_at) - Date.parse(t.now)) / 60000;
    const total = (Date.parse(on.ends_at) - Date.parse(on.starts_at)) / 60000;
    return `<section class="qrow" aria-label="Happening now">
      <div class="head"><span class="eyebrow">Now</span><span class="title">${esc(on.title)}</span><span class="spacer"></span><span class="muted">${dur(left)} left${on.location ? ` · ${esc(on.location)}` : ""}</span></div>
      ${bar(left, total, `${dur(left)} left`)}
      ${n ? `<div class="muted">Then ${esc(n.title)} at ${hm(n.starts_at)}</div>` : ""}
    </section>`;
  }
  if (tr) {
    const verb = tr.online ? "Join" : "Leave";
    const m = tr.minutes_to_leave;
    const wrap = new Date(Date.parse(tr.leave_by) - 10 * 60000).toISOString();
    const line =
      m > 0
        ? `${verb} by ${hm(tr.leave_by)}, in ${dur(m)}`
        : m === 0
          ? `Time to ${verb.toLowerCase()} now`
          : `${verb} now if you can. It starts at ${hm(tr.starts_at)}`;
    const hint = m > 10 ? `I'll say "wrap up" at ${hm(wrap)}, then "time to go"` : m > 0 ? "Good moment to save and note where you are" : "";
    return `<section class="qrow" aria-label="Next">
      <div class="head"><span class="eyebrow">Next</span><span class="title">${esc(tr.title)} at ${hm(tr.starts_at)}</span><span class="spacer"></span>${tr.location && !tr.online ? `<span class="muted">${esc(tr.location)}</span>` : ""}</div>
      ${bar(Math.max(0, Math.min(m, 120)), 120, `${dur(Math.max(0, m))} until you need to ${verb.toLowerCase()}`)}
      <div class="row base" style="gap:6px 12px"><span class="leave">${line}</span><span class="spacer"></span>${hint ? `<span class="muted">${hint}</span>` : ""}</div>
    </section>`;
  }
  if (n) {
    return `<section class="qrow" aria-label="Next">
      <div class="head"><span class="eyebrow">Next</span><span class="title">${esc(n.title)}</span><span class="spacer"></span><span class="muted">${esc(shortDay(n.starts_at))} ${hm(n.starts_at)}</span></div>
    </section>`;
  }
  return "";
}

/** One heads-up at a time; the rest wait in Day. */
function headsUp(alerts, more) {
  const a = alerts[0];
  return `<section class="headsup ${a.severity === "high" ? "high" : ""}" aria-label="Heads up">
    <span class="mark" aria-hidden="true"></span>
    <div class="body"><span style="font-weight:600">${esc(a.title)}</span>${a.body ? ` <span class="muted" style="font-size:15px">${esc(a.body)}</span>` : ""}${a.url ? ` <a href="${esc(a.url)}" target="_blank" rel="noopener">Open</a>` : ""}</div>
    ${more > 0 ? `<button class="linkbtn" type="button" data-tab="day" style="white-space:nowrap;padding:0">${more} more in Day</button>` : ""}
    <button class="btn plain small" type="button" data-action="alert-seen" data-id="${a.id}" aria-label="Dismiss ${esc(a.title)}">✕</button>
  </section>`;
}

/** "Did you finish …?" when the assistant saw a sign but wasn't sure. Answers are handled by the Done screen. */
function doneCheckCard(c) {
  if (!c) return "";
  return `<div style="margin-top:16px"><section class="card ask" aria-label="Did you finish this?" style="padding:16px 20px">
    <div style="font-size:15px;font-weight:500">Did you finish ${esc(c.title)}?</div>
    ${c.quote ? `<div class="muted small">Saw: “${esc(c.quote)}”</div>` : ""}
    <div class="row">
      <button class="btn outline" type="button" data-action="done-yes" data-id="${c.id}">Yes, it's done</button>
      <button class="btn plain" type="button" data-action="done-no" data-id="${c.id}">Not yet</button>
    </div></section></div>`;
}

function questionCard(q) {
  const open = otherOpenFor === q.id;
  return `<section class="card ask" aria-label="Quick check" style="padding:16px 20px">
    <div style="font-size:15px;font-weight:500">Quick check, ${hm(q.at)}: ${esc(cap(q.question))}</div>
    ${
      open
        ? `<form class="row" data-form="other" data-id="${q.id}"><label class="muted" for="other-${q.id}" style="width:100%">What were you doing?</label>
            <input type="text" id="other-${q.id}" name="answer" maxlength="300" style="flex:1;min-width:180px" autocomplete="off" data-key="other-input">
            <button class="btn outline" type="submit">Save</button>
            <button class="btn plain" type="button" data-action="other-cancel">Cancel</button></form>`
        : `<div class="row">
            <button class="btn outline" type="button" data-action="answer" data-id="${q.id}" data-answer="yes" data-key="yes">Yes<kbd class="hide-phone">Y</kbd></button>
            <button class="btn outline" type="button" data-action="answer" data-id="${q.id}" data-answer="no" data-key="no">No<kbd class="hide-phone">N</kbd></button>
            <button class="btn plain" type="button" data-action="other" data-id="${q.id}" data-key="other">Something else…</button>
            <span class="spacer"></span><span class="muted small hide-phone">Guess, ${Math.round(q.confidence * 100)}% sure</span>
          </div>`
    }
  </section>`;
}

export function planCard(t, hidden) {
  const p = t.plan;
  const head = `<div class="row base"><h2>Today</h2><span class="spacer"></span><span class="muted small">${
    t.plan_running ? "Writing today's plan…" : p ? `planned ${hm(p.generated_at)}` : ""
  }</span></div>`;
  if (!p) {
    return `<section class="card" aria-label="Today's plan">${head}
      <p class="empty" style="margin:0">${t.plan_running ? "This takes a minute or two on the Mac. It appears here by itself." : "No plan yet today."}</p>
      ${t.plan_running ? "" : `<div><button class="btn plain small" type="button" data-action="plan-refresh" style="padding-left:0">Plan my day</button></div>`}
    </section>`;
  }
  const focusId = t.focus?.id;
  const items = p.today
    .filter((i) => !(i.task_id && hidden.tasks.has(i.task_id)))
    .map((i) => {
      const isNow = i.task_id && i.task_id === focusId;
      const check = i.task_id
        ? `<button class="check ${isNow ? "now" : ""}" type="button" data-action="task-done" data-id="${i.task_id}" aria-label="Mark ${esc(i.title)} done"></button>`
        : `<span class="check" aria-hidden="true" style="border-style:dashed"></span>`;
      return `<li class="item ${isNow ? "now" : ""}">${check}<div><div class="t">${esc(i.title)}</div>${
        i.first_step ? `<div class="muted">${esc(cap(i.first_step))}</div>` : ""
      }</div></li>`;
    })
    .join("");
  const wait = p.can_wait.length
    ? `<details><summary class="muted" style="cursor:pointer;color:var(--link);font-weight:500;font-size:14px">Can wait (${p.can_wait.length})</summary>
        <ul class="list" style="margin-top:8px">${p.can_wait.map((c) => `<li class="muted">${esc(c)}</li>`).join("")}</ul></details>`
    : "";
  return `<section class="card" aria-label="Today's plan">${head}
    ${items ? `<ul class="list">${items}</ul>` : `<p class="empty" style="margin:0">Nothing must happen today.</p>`}
    <div class="row">${wait}<span class="spacer"></span><button class="btn plain small" type="button" data-action="plan-refresh">Re-plan</button></div>
  </section>`;
}

export function alertsCard(alerts, more) {
  return `<section class="card" aria-label="Heads up"><h2>Heads up</h2>
    ${alerts
      .map(
        (a) => `<div class="alert ${a.severity === "high" ? "high" : ""}"><span class="dot" aria-hidden="true"></span>
        <div class="body" style="font-size:14px"><span style="font-weight:600">${esc(a.title)}</span>${a.body ? ` <span class="muted" style="font-size:14px">${esc(a.body)}</span>` : ""}
        ${a.url ? ` <a href="${esc(a.url)}" target="_blank" rel="noopener">Open</a>` : ""}</div>
        <button class="x" type="button" data-action="alert-seen" data-id="${a.id}" aria-label="Dismiss ${esc(a.title)}">✕</button></div>`,
      )
      .join("")}
    ${more ? `<div class="muted">+${more} more</div>` : ""}
  </section>`;
}

export function dayCard(d) {
  const cats = (d?.by_category ?? []).filter((c) => c.seconds >= 60);
  if (!cats.length) return "";
  const bar = cats.map((c) => `<div style="flex-grow:${c.seconds};background:${catColor(c.category)}"></div>`).join("");
  const label = cats.map((c) => `${catLabel(c.category)} ${dur(c.seconds / 60)}`).join(", ");
  return `<section class="card" aria-label="Your day so far" style="gap:10px">
    <div class="row base"><h2>Your day so far</h2><span class="spacer"></span><button class="btn plain small" type="button" data-tab="day">Open Day</button></div>
    <div class="daybar" role="img" aria-label="${esc(label)}">${bar}</div>
    <div class="legend">${cats.map((c) => `<span><i style="background:${catColor(c.category)}"></i>${catLabel(c.category)} ${dur(c.seconds / 60)}</span>`).join("")}</div>
  </section>`;
}

/** A sign-in that stopped working: one card, one button. It replaces the alert for it. */
function reconnectCard(s) {
  const it = s?.items?.find((i) => i.state === "reconnect");
  if (!it) return "";
  const why =
    it.id === "google"
      ? "Google signs this app out every 7 days while it's in testing. One click brings it back."
      : it.detail;
  const here = inMacApp() || ["127.0.0.1", "localhost"].includes(location.hostname);
  return `<section class="card ask" aria-label="Reconnect">
    <div><div class="eyebrow">Needs you</div><h2 style="margin-top:4px">${esc(it.action?.label || `Reconnect ${it.label}`)}</h2></div>
    <p class="muted" style="margin:0">${esc(why)}</p>
    ${pendingBlock(it.id)}
    ${here && it.action ? `<div><button class="btn primary" type="button" data-action="setup-start" data-id="${esc(it.id)}" data-key="reconnect">${esc(it.action.label)}</button></div>` : `<p class="muted small" style="margin:0">Open the assistant on your Mac to reconnect.</p>`}
  </section>`;
}

function bootstrapCard(b) {
  if (!b || !["running", "paused"].includes(b.state)) return "";
  const sources = (b.sources ?? []).slice(0, 6);
  const why = { on_battery: "waiting until you're plugged in", busy: "waiting while the Mac is busy", user_active: "waiting until you take a break", paused_by_user: "paused" }[b.reason] ?? "";
  return `<section class="card" aria-label="Getting to know you">
    <div class="row base"><h2>Getting to know you</h2><span class="spacer"></span><span class="muted small">${b.state === "paused" ? esc(why || "paused") : "reading in the background"}</span></div>
    ${sources
      .map((s) => {
        const pct = s.total ? Math.round((100 * s.done) / s.total) : s.state === "done" ? 100 : 0;
        return `<div><div class="row base" style="font-size:14px"><span>${esc(s.label)}</span><span class="spacer"></span><span class="muted small">${s.state === "done" ? "done" : s.total ? `${s.done} of ${s.total}` : esc(s.state)}</span></div>
          <div class="progress" aria-hidden="true"><div style="width:${pct}%"></div></div></div>`;
      })
      .join("")}
    ${(b.highlights ?? []).length ? `<ul class="list" style="gap:4px">${b.highlights.slice(0, 3).map((x) => `<li style="font-size:14px">${esc(x)}</li>`).join("")}</ul>` : ""}
    <div><button class="btn plain small" type="button" data-action="${b.state === "paused" ? "bootstrap-resume" : "bootstrap-pause"}" style="padding-left:0">${b.state === "paused" ? "Resume" : "Pause"}</button></div>
  </section>`;
}

// ---------- actions ----------

export function onAction(action, el, ctx) {
  const { store, api } = ctx;
  const id = Number(el.dataset.id);
  switch (action) {
    case "setup-start":
      startSetup(el.dataset.id).then(() => ctx.refresh()).catch(ctx.reportError);
      return true;
    case "task-done": {
      const title = findTitle(store.today, id);
      const entry = { at: new Date().toISOString(), kind: "task", task_id: id, title, local: true };
      ctx.act({
        label: feedback.taskDone(title),
        apply: () => {
          store.hidden.tasks.add(id);
          store.today.done_today = [...(store.today.done_today ?? []), entry];
        },
        send: () => ctx.queue("POST", `/tasks/${id}/done`),
        revert: {
          local: () => {
            store.hidden.tasks.delete(id);
            store.today.done_today = (store.today.done_today ?? []).filter((x) => x !== entry);
          },
          send: () => api(`/tasks/${id}/reopen`, { method: "POST" }),
        },
      });
      return true;
    }
    case "not-now": {
      ctx.notNow.set(id, 60);
      ctx.act({
        label: "Set aside for an hour",
        apply: () => {},
        send: () => Promise.resolve(),
        revert: { local: () => ctx.notNow.clear(id), send: () => Promise.resolve() },
      });
      return true;
    }
    case "resume-tabs": {
      const tabs = (store.today.focus?.resume?.context ?? []).filter((u) => /^https?:\/\//.test(u)).slice(0, 8);
      // Opening several windows only works straight from the click, so do it here.
      for (const u of tabs) window.open(u, "_blank", "noopener");
      // Opening where you were is the 2-minute starter, so it counts as that step.
      if (el.dataset.starter === "1") stepDone(ctx, id, 1);
      return true;
    }
    case "open-starter":
      // The link opens by itself (it's an <a>); this only ticks the starter step.
      if (el.dataset.starter === "1") stepDone(ctx, id, 1);
      return false;
    case "step-done":
      stepDone(ctx, id, Number(el.dataset.n));
      return true;
    case "work-open":
      work.prepare(store.today);
      ctx.go("work");
      return true;
    case "step-split":
    case "step-stuck": {
      const split = action === "step-split";
      ctx.act({
        label: split ? "Split into smaller steps" : "Here's a smaller start",
        apply: () => {},
        send: () =>
          api(split ? `/tasks/${id}/steps/${el.dataset.n}/split` : `/tasks/${id}/stuck`, {
            method: "POST",
            body: { rev: store.today.focus?.breakdown?.rev },
          }).then((view) => {
            if (store.today.focus?.id === id) store.today.focus.breakdown = view;
          }),
        revert: { send: () => api(`/tasks/${id}/breakdown/undo`, { method: "POST" }) },
      });
      return true;
    }
    case "answer": {
      const answer = el.dataset.answer;
      answerQuestion(ctx, id, answer);
      return true;
    }
    case "other":
      otherOpenFor = id;
      store.emit();
      document.getElementById(`other-${id}`)?.focus();
      return true;
    case "other-cancel":
      otherOpenFor = null;
      store.emit();
      return true;
    case "alert-seen":
      ctx.act({
        label: "Dismissed",
        apply: () => store.hidden.alerts.add(id),
        send: () => ctx.queue("POST", `/alerts/${id}/seen`),
        revert: { local: () => store.hidden.alerts.delete(id), send: () => api(`/alerts/${id}/unseen`, { method: "POST" }) },
      });
      return true;
    case "plan-refresh":
      api("/plan/refresh", { method: "POST" })
        .then(() => {
          if (store.today) store.today.plan_running = true;
          store.emit();
          setTimeout(ctx.refresh, 4000);
        })
        .catch(ctx.reportError);
      return true;
    case "forget-15":
      ctx.later({
        label: "Forgetting the last 15 minutes",
        send: () => api("/activity?minutes=15", { method: "DELETE" }),
      });
      return true;
    case "bootstrap-pause":
    case "bootstrap-resume":
      api(`/bootstrap/${action === "bootstrap-pause" ? "pause" : "resume"}`, { method: "POST" })
        .then(() => (store.bootstrap = null))
        .then(ctx.refresh)
        .catch(ctx.reportError);
      return true;
  }
  return false;
}

/** Ticks a step at once (the screen moves to the next one) with Undo, and tells the hub. */
/** Ticks step n in a step list on screen and moves to the next one. */
export function markStepDone(b, n) {
  const s = b?.steps?.[n - 1];
  if (!s || s.done_at) return;
  s.done_at = new Date().toISOString();
  b.steps_done++;
  const i = b.steps.findIndex((x) => !x.done_at);
  b.all_done = i < 0;
  b.step = i < 0 ? null : b.steps[i];
  b.step_index = i < 0 ? b.steps.length : i + 1;
  b.slot = null;
}

export function stepDone(ctx, id, n) {
  const { store, api } = ctx;
  const b = store.today?.focus?.id === id ? store.today.focus.breakdown : null;
  if (!b) return;
  const before = structuredClone(b);
  const rev = b.rev;
  ctx.act({
    label: feedback.stepDone(),
    apply: () => {
      const s = b.steps[n - 1];
      if (!s || s.done_at) return;
      store.today.done_today = [...(store.today.done_today ?? []), { at: new Date().toISOString(), kind: "step", task_id: id, title: s.text, local: true }];
      // Kept over polls until the hub has it, so the screen never jumps back to the old step.
      store.hidden.steps.set(`${id}:${n}`, Date.now());
      markStepDone(b, n);
    },
    send: () => ctx.queue("POST", `/tasks/${id}/steps/${n}/done`, { rev }),
    revert: {
      local: () => {
        store.hidden.steps.delete(`${id}:${n}`);
        if (store.today?.focus?.id === id) store.today.focus.breakdown = before;
        store.today.done_today = (store.today.done_today ?? []).slice(0, -1);
      },
      send: () => api(`/tasks/${id}/steps/${n}/done`, { method: "DELETE" }),
    },
  });
}

function answerQuestion(ctx, id, answer) {
  const { store, api } = ctx;
  otherOpenFor = null;
  ctx.act({
    label: answer === "yes" ? "Thanks, noted" : answer === "no" ? "Got it, I'll guess better" : "Thanks, noted",
    apply: () => store.hidden.questions.add(id),
    send: () => ctx.queue("POST", `/guesses/${id}/answer`, { answer }),
    revert: { local: () => store.hidden.questions.delete(id), send: () => api(`/guesses/${id}/answer`, { method: "DELETE" }) },
  });
}

function findTitle(t, id) {
  if (t.focus?.id === id) return t.focus.title;
  return t.plan?.today.find((i) => i.task_id === id)?.title ?? "task";
}

export function mount(el, ctx) {
  const onSubmit = (e) => {
    const form = e.target.closest("[data-form=other]");
    if (!form) return;
    e.preventDefault();
    const answer = new FormData(form).get("answer")?.toString().trim();
    if (answer) answerQuestion(ctx, Number(form.dataset.id), answer);
  };
  el.addEventListener("submit", onSubmit);
  // Keep the clock and countdown moving between polls.
  const tick = setInterval(() => {
    if (ctx.store.today) {
      ctx.store.today.now = new Date().toISOString();
      if (otherOpenFor === null) ctx.store.emit();
    }
  }, 60_000);
  return () => {
    el.removeEventListener("submit", onSubmit);
    clearInterval(tick);
  };
}

export function onKey(e, ctx) {
  const t = ctx.store.today;
  const q = t?.questions.find((x) => !ctx.store.hidden.questions.has(x.id));
  if (!q || otherOpenFor !== null) return;
  const k = e.key.toLowerCase();
  if (k === "y" || k === "n") {
    e.preventDefault();
    answerQuestion(ctx, q.id, k === "y" ? "yes" : "no");
  }
}
