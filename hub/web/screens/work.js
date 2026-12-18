import { cap, dur, esc, hm } from "../util.js";
import { disc } from "../timer.js";
import * as feedback from "../feedback.js";
import { stepDone } from "./now.js";

// "Work with me": a quiet session with a goal, a timer you can see and a gentle check-in now and
// then, like working next to someone. Notifications wait until it ends or you take a break.

const MINUTES = [15, 25, 45, 60];
const CHECKINS = [
  [0, "Off"],
  [10, "10 min"],
  [15, "15 min"],
  [25, "25 min"],
];

const draft = { goal: "", task_id: null, minutes: 25, checkin: 15 };
let summary = null; // { session, done, held } after End, until he goes back to Now
let checkinReply = null; // short line shown after answering a check-in
let prepared = false;

/** Called from Now's "Work with me" button: start from the current step, or the task. */
export function prepare(today) {
  const f = today?.focus;
  draft.goal = f?.title ?? "";
  draft.task_id = f?.id ?? null;
  summary = null;
  prepared = true;
}

export function render(store) {
  const t = store.today;
  if (t.session) return sessionView(t);
  if (summary) return summaryView(t);
  if (!prepared) prepare(t);
  return setupView(t);
}

function setupView(t) {
  const seg = (name, list, cur) =>
    `<div class="seg" role="group" aria-label="${name}">${list
      .map(([v, label]) => `<button type="button" data-action="work-pick" data-field="${name}" data-v="${v}" aria-pressed="${v === cur}">${label}</button>`)
      .join("")}</div>`;
  return `<div class="narrow" style="gap:20px">
    <div>
      <div class="eyebrow">Work with me</div>
      <h1 class="focus-title">What's the one thing for this session?</h1>
    </div>
    <form class="card" data-form="work-start" style="gap:18px">
      <div class="field"><label for="work-goal">Goal</label>
        <input type="text" id="work-goal" name="goal" maxlength="200" value="${esc(draft.goal)}" placeholder="e.g. Finish the proof for 3b" autocomplete="off" data-key="work-goal" required></div>
      <div class="field"><label id="lbl-min">How long</label>${seg("minutes", MINUTES.map((m) => [m, `${m} min`]), draft.minutes)}</div>
      <div class="field"><label>Quiet check-ins</label>${seg("checkin", CHECKINS, draft.checkin)}</div>
      <p class="muted" style="margin:0">While we work, notifications wait. "Time to leave" and urgent travel or security alerts still come through.</p>
      <div class="row"><button class="btn primary" type="submit" data-key="work-start">Start</button>
        <button class="btn plain" type="button" data-tab="now">Not now</button></div>
    </form>
  </div>`;
}

function sessionView(t) {
  const s = t.session;
  const nowMs = Date.parse(t.now);
  const left = Math.max(0, Math.round((Date.parse(s.planned_end_at) - nowMs) / 60000));
  const total = Math.max(1, Math.round((Date.parse(s.planned_end_at) - Date.parse(s.started_at)) / 60000));
  const over = nowMs >= Date.parse(s.planned_end_at);
  const f = t.focus && t.focus.id === s.task_id ? t.focus : null;
  const b = f?.breakdown?.steps_total ? f.breakdown : null;
  const step = b && !b.all_done ? b.step : null;
  const tr = t.transition && t.transition.minutes_to_leave < 120 ? t.transition : null;
  const done = (t.done_today ?? []).filter((d) => d.at >= s.started_at);
  const due = !s.on_break && (s.checkin_due || (s.next_checkin_at && Date.parse(s.next_checkin_at) <= nowMs));
  const inMin = Math.round((nowMs - Date.parse(s.started_at)) / 60000);
  const label = `${dur(left)} left in this session, until ${hm(s.planned_end_at)}`;
  const primary = step
    ? `<button class="btn primary" type="button" data-action="step-done" data-id="${f.id}" data-n="${b.step_index}" data-key="step-done">Done step</button>
       <button class="btn plain" type="button" data-action="step-stuck" data-id="${f.id}" data-key="step-stuck">Feeling stuck?</button>`
    : `<button class="btn primary" type="button" data-action="work-end" data-id="${s.id}" data-key="work-end">I'm done</button>`;
  return `<div class="workbar" role="status">
      <svg class="watchmark" viewBox="0 0 14 14" aria-hidden="true" style="width:16px;height:16px"><circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="7" cy="7" r="2.5" fill="currentColor"/></svg>
      <span><b>${s.kind === "focus" ? "Focus block" : "Working with you"}</b> · since ${hm(s.started_at)}, until ${hm(s.planned_end_at)}</span>
      <span class="spacer"></span>
      ${s.on_break ? `<span class="muted">On a break, notifications are on</span>` : s.held ? `<span class="muted">Holding ${s.held} thing${s.held > 1 ? "s" : ""} for later</span>` : ""}
      <button class="btn plain small" type="button" data-action="work-end" data-id="${s.id}">End</button>
    </div>
    <div class="narrow" style="gap:24px;padding-top:8px">
      <div class="work">
        <div class="disc-col">${disc(180, left, total, label)}
          <div><div class="left">${over ? "Time's up" : `${dur(left)} left`}</div><div class="muted">${over ? `planned until ${hm(s.planned_end_at)}` : `until ${hm(s.planned_end_at)}`}</div></div>
        </div>
        <div class="col" style="flex:1;gap:12px">
          <div class="eyebrow">Your goal for this session</div>
          <h1 class="work-goal">${esc(s.goal)}</h1>
          ${step ? `<div class="step"><div class="eyebrow">Step ${b.step_index} of ${b.steps_total} · about ${dur(step.minutes)}</div><div class="big">${esc(cap(step.text))}</div><div class="muted">Done when: ${esc(step.done_when)}</div></div>` : ""}
          <div class="row" style="gap:4px">${primary}
            ${over || left <= 5 ? `<button class="btn outline" type="button" data-action="work-extend" data-id="${s.id}">15 more min</button>` : ""}</div>
          ${tr ? `<div class="leave">${tr.minutes_to_leave > 0 ? `${tr.online ? "Join" : "Leave"} by ${hm(tr.leave_by)} for ${esc(tr.title)}, in ${dur(tr.minutes_to_leave)}` : `Time to ${tr.online ? "join" : "leave"} for ${esc(tr.title)}`}</div>` : ""}
        </div>
      </div>
      ${
        due
          ? `<section class="card ask" aria-label="Check-in" style="gap:12px">
          <div style="font-size:17px;font-weight:600">${dur(inMin)} in. How's it going?</div>
          <div class="row">
            <button class="btn outline" type="button" data-action="work-checkin" data-id="${s.id}" data-answer="on_it" data-key="ck-on">Still going</button>
            <button class="btn outline" type="button" data-action="work-checkin" data-id="${s.id}" data-answer="drifted" data-key="ck-drift">I drifted off</button>
            <button class="btn outline" type="button" data-action="work-checkin" data-id="${s.id}" data-answer="break" data-key="ck-break">Taking a break</button>
          </div></section>`
          : checkinReply
            ? `<p class="muted" style="margin:0">${esc(checkinReply)}</p>`
            : ""
      }
      <section class="col" style="gap:8px;padding:0 4px">
        <div class="eyebrow">Done in this session</div>
        ${done.length ? `<ul class="list done-list">${done.map(doneRow).join("")}</ul>` : `<p class="muted" style="margin:0">Nothing yet, and that's fine. Start small.</p>`}
        <p class="muted" style="margin:6px 0 0">${s.checkin_minutes ? `A quiet check-in every ${s.checkin_minutes} min. ` : ""}Notifications wait until you end or take a break, except "time to leave" and urgent travel or security alerts.</p>
      </section>
    </div>`;
}

function summaryView(t) {
  const { session: s, done, held } = summary;
  const ending = (summary.ending ??= done.length ? feedback.stepDone() : "Time spent on it counts, even without a tick.");
  const mins = Math.max(1, Math.round((Date.parse(s.ended_at) - Date.parse(s.started_at)) / 60000));
  return `<div class="narrow" style="gap:18px">
    <div><div class="eyebrow">Session ended · ${dur(mins)}</div><h1 class="focus-title">${esc(s.goal)}</h1>
      <p class="muted" style="margin:8px 0 0;font-size:16px">${esc(ending)}</p></div>
    <section class="card">
      <h2>What got done</h2>
      ${done.length ? `<ul class="list done-list">${done.map(doneRow).join("")}</ul>` : `<p class="muted" style="margin:0">Nothing ticked off this time.</p>`}
      ${held ? `<p class="muted" style="margin:0">${held} thing${held > 1 ? "s" : ""} waited while you worked. They're in Day and in one notification.</p>` : ""}
    </section>
    <div class="row"><button class="btn primary" type="button" data-action="work-back" data-key="work-back">Back to Now</button>
      <button class="btn plain" type="button" data-action="work-again">Another session</button></div>
  </div>`;
}

function doneRow(d) {
  return `<li><span class="when">${hm(d.at)}</span><svg class="tick" viewBox="0 0 14 14" aria-hidden="true"><path d="M2.5 7.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span>${esc(cap(d.title))}</span></li>`;
}

// ---------- actions ----------

export function onAction(action, el, ctx) {
  const { store, api } = ctx;
  const id = Number(el.dataset.id);
  switch (action) {
    case "work-pick": {
      const goal = document.getElementById("work-goal");
      if (goal) draft.goal = goal.value;
      draft[el.dataset.field === "minutes" ? "minutes" : "checkin"] = Number(el.dataset.v);
      store.emit();
      return true;
    }
    case "work-checkin": {
      const answer = el.dataset.answer;
      const step = store.today.focus?.breakdown?.step?.text;
      checkinReply =
        answer === "on_it"
          ? "Good. I'll check in again later."
          : answer === "drifted"
            ? `No problem, it happens. Back to: ${step ? cap(step) : store.today.session.goal}.`
            : "Enjoy the break. Notifications are on for 10 minutes.";
      if (store.today.session) store.today.session.checkin_due = false;
      if (store.today.session) store.today.session.next_checkin_at = null;
      store.emit();
      ctx.queue("POST", `/focus/sessions/${id}/checkins`, { answer }).then(ctx.refresh).catch(ctx.reportError);
      return true;
    }
    case "work-extend":
      api(`/focus/sessions/${id}/extend`, { method: "POST", body: { minutes: 15 } })
        .then(ctx.refresh)
        .catch(ctx.reportError);
      return true;
    case "work-end": {
      const before = store.today.session;
      ctx.act({
        label: "Session ended",
        apply: () => {
          summary = { session: { ...before, ended_at: new Date().toISOString() }, done: (store.today.done_today ?? []).filter((d) => d.at >= before.started_at), held: before.held ?? 0 };
          store.today.session = null;
        },
        send: () =>
          api(`/focus/sessions/${id}/end`, { method: "POST", body: {} }).then((r) => {
            if (summary) summary = { ...r, ending: summary.ending };
          }),
        revert: {
          local: () => {
            summary = null;
            store.today.session = before;
          },
          send: () => api(`/focus/sessions/${id}/resume`, { method: "POST" }),
        },
      });
      ctx.go("work");
      return true;
    }
    case "work-back":
      summary = null;
      checkinReply = null;
      ctx.go("now");
      return true;
    case "work-again":
      summary = null;
      prepare(store.today);
      store.emit();
      return true;
  }
  return false;
}

export function mount(el, ctx) {
  const onSubmit = (e) => {
    const form = e.target.closest("[data-form=work-start]");
    if (!form) return;
    e.preventDefault();
    const goal = new FormData(form).get("goal")?.toString().trim();
    if (!goal) return;
    draft.goal = goal;
    checkinReply = null;
    ctx
      .api("/focus/sessions", {
        method: "POST",
        body: { goal, task_id: draft.task_id ?? undefined, minutes: draft.minutes, kind: "with_me", checkin_minutes: draft.checkin },
      })
      .then((r) => {
        ctx.store.today.session = r.session;
        ctx.store.emit();
        ctx.go("now");
      })
      .catch(ctx.reportError);
  };
  el.addEventListener("submit", onSubmit);
  const tick = setInterval(() => {
    if (ctx.store.today) {
      ctx.store.today.now = new Date().toISOString();
      if (document.activeElement?.id !== "work-goal") ctx.store.emit();
    }
  }, 30_000);
  return () => {
    el.removeEventListener("submit", onSubmit);
    clearInterval(tick);
  };
}

export function onKey() {}
