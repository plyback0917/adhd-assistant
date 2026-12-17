import { inMacApp, pendingBlock, start as startSetup } from "../setup.js";
import { cap, catColor, catLabel, dueText, dur, esc, hm, longDay, sureness } from "../util.js";

// The first screen: one focus, the time until the next thing, one question, and what needs a look.

let otherOpenFor = null; // question id whose "Something else" box is open

export function render(store) {
  const t = store.today;
  const h = store.hidden;
  const questions = t.questions.filter((q) => !h.questions.has(q.id));
  // A sign-in that needs redoing gets its own card, so its alert isn't listed twice.
  const reconnecting = store.setup?.items?.some((i) => i.state === "reconnect");
  const alerts = t.alerts.items.filter((a) => !h.alerts.has(a.id) && !(reconnecting && a.kind === "auth"));
  return `
  <div class="grid">
    <div class="col">
      <div class="row base"><div class="clock">${hm(t.now)}</div><div class="muted" style="font-size:15px">${longDay(t.now)}</div></div>
      ${reconnectCard(store.setup)}
      ${bootstrapCard(store.bootstrap)}
      ${focusCard(t, h)}
      ${nextCard(t)}
      ${questions.length ? questionCard(questions[0]) : ""}
    </div>
    <div class="col">
      ${planCard(t, h)}
      ${alerts.length ? alertsCard(alerts, t.alerts.more) : ""}
      ${dayCard(t.day_so_far)}
    </div>
  </div>
  <div class="footer-note">
    <span>Nothing is sent or paid without your tap.</span>
    <span class="spacer"></span>
    <button class="btn plain small" type="button" data-action="forget-15" data-key="forget-15">Forget the last 15 min</button>
  </div>`;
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
    return `<section class="card" aria-label="Focus">
      <div class="row muted">${doingLine(t)}</div>
      <div><div class="eyebrow">Focus</div><h1 class="focus-title">Nothing pressing right now</h1></div>
      <p class="muted" style="margin:0">No open tasks with a deadline. New ones appear here by themselves when they turn up in your mail, QMplus or messages.</p>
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
  const why = { doing: "", plan: "First on today's plan", due: "Nearest deadline" }[f.why] ?? "";
  const doneBtn = (filled) =>
    `<button class="btn ${filled ? "primary" : "plain"}" type="button" data-action="task-done" data-id="${f.id}" data-key="done">Mark done</button>`;
  // One filled button. With steps: opening the thing is the 2-minute starter, after that it's "Done step".
  let primary;
  let open = "";
  if (s && !b.all_done && !(s.starter && b.step_index === 1 && (tabs.length || f.url))) {
    primary = `<button class="btn primary" type="button" data-action="step-done" data-id="${f.id}" data-n="${b.step_index}" data-key="step-done">Done step</button>`;
    if (tabs.length) open = `<button class="btn plain" type="button" data-action="resume-tabs" data-key="resume">Reopen my tabs</button>`;
    else if (f.url) open = `<a class="btn plain" href="${esc(f.url)}" target="_blank" rel="noopener" style="text-decoration:none">Open it</a>`;
  } else if (b?.all_done) primary = doneBtn(true);
  else if (tabs.length) primary = `<button class="btn primary" type="button" data-action="resume-tabs" data-id="${f.id}" data-starter="${s ? 1 : 0}" data-key="resume">Resume where I left off</button>`;
  else if (f.url) primary = `<a class="btn primary" href="${esc(f.url)}" target="_blank" rel="noopener" data-action="open-starter" data-id="${f.id}" data-starter="${s ? 1 : 0}" style="text-decoration:none">Open it</a>`;
  else primary = doneBtn(true);
  const secondary = [
    open,
    s && !b.all_done && !s.atomic ? `<button class="btn plain" type="button" data-action="step-split" data-id="${f.id}" data-n="${b.step_index}" data-key="step-split">Too big</button>` : "",
    s && !b.all_done ? `<button class="btn plain" type="button" data-action="step-stuck" data-id="${f.id}" data-key="step-stuck">Stuck</button>` : "",
    !b && (tabs.length || f.url) ? doneBtn(false) : "",
    `<button class="btn plain" type="button" data-action="not-now" data-id="${f.id}" data-key="not-now">Not now</button>`,
  ].join("");
  return `<section class="card" aria-label="Focus" style="padding:22px">
    <div class="row muted">${doingLine(t)}</div>
    <div>
      <div class="eyebrow">Focus${why ? ` <span style="text-transform:none;letter-spacing:0;font-weight:500">· ${why}</span>` : ""}</div>
      <h1 class="focus-title">${esc(f.title)}</h1>
      ${f.due_at ? `<div class="due">${esc(dueText(f.due_at, new Date(t.now)))}${b?.start_by?.label ? ` · ${esc(b.start_by.label)}` : ""}</div>` : ""}
    </div>
    ${s ? stepBlock(b, s) : b?.all_done ? `<div class="step"><div class="big">Every step is done. Mark it done when it's handed in.</div></div>` : ""}
    ${step ? `<div class="step"><div class="muted">Next small step</div><div class="big">${esc(cap(step))}</div></div>` : ""}
    ${where || r?.summary ? `<div><div style="font-weight:600;font-size:14px">Where you left off</div><div style="font-size:14px">${esc(where || r.summary)}${tabs.length ? ` · ${tabs.length} tab${tabs.length > 1 ? "s" : ""}` : ""}</div></div>` : ""}
    ${b?.hint === "ask" ? `<div class="muted small">Might be quicker to ask someone: office hours or a course mate.</div>` : ""}
    <div class="row">${primary}${secondary}</div>
    ${b ? allSteps(b, f.id) : ""}
  </section>`;
}

function stepBlock(b, s) {
  const pct = Math.round((100 * b.steps_done) / b.steps_total);
  return `<div class="step">
      <div class="muted">Next small step · ${b.step_index} of ${b.steps_total} · about ${dur(s.minutes)}</div>
      <div class="big">${esc(cap(s.text))}</div>
      <div class="muted small" style="margin-top:6px">Done when: ${esc(s.done_when)}</div>
      ${b.slot?.label ? `<div class="small" style="margin-top:4px;color:var(--amber, #D98A1E)">${esc(b.slot.label)}</div>` : ""}
      <div class="progress" style="margin-top:10px" role="img" aria-label="${b.steps_done} of ${b.steps_total} steps done"><div style="width:${Math.max(2, pct)}%"></div></div>
    </div>`;
}

function allSteps(b, id) {
  const left = dur(b.estimate.buffered_left);
  return `<details class="steps-all">
      <summary class="muted small">All steps · about ${left} left, with a buffer${b.personalising ? " · tailoring to the brief" : ""}</summary>
      <ol class="list" style="gap:4px;margin:8px 0 0 18px;padding:0">
        ${b.steps.map((x) => `<li style="font-size:14px${x.done_at ? ";color:var(--muted, #888)" : ""}">${x.done_at ? "✓ " : ""}${esc(x.text)} <span class="muted small">${dur(x.minutes)}</span></li>`).join("")}
      </ol>
      ${b.materials.length ? `<div style="margin-top:10px;font-weight:600;font-size:14px">What you need</div><ul class="list" style="gap:2px;margin:4px 0 0 18px;padding:0">${b.materials.map((m) => `<li style="font-size:14px">${esc(m)}</li>`).join("")}</ul>` : ""}
      ${b.done_criteria.length ? `<div style="margin-top:10px;font-weight:600;font-size:14px">Done means</div><ul class="list" style="gap:2px;margin:4px 0 0 18px;padding:0">${b.done_criteria.map((m) => `<li style="font-size:14px">${esc(m)}</li>`).join("")}</ul>` : ""}
      <div style="margin-top:8px"><button class="btn plain small" type="button" data-action="task-done" data-id="${id}" style="padding-left:0">Mark whole task done</button></div>
    </details>`;
}

function nextCard(t) {
  const on = t.now_on;
  const n = t.next;
  if (!on && !n) return "";
  if (on && (!n || on.ends_at)) {
    const left = on.ends_at ? (Date.parse(on.ends_at) - Date.parse(t.now)) / 60000 : null;
    const total = on.ends_at ? (Date.parse(on.ends_at) - Date.parse(on.starts_at)) / 60000 : null;
    const pct = total ? Math.min(100, Math.max(2, 100 * (1 - left / total))) : 50;
    return `<section class="card" aria-label="Happening now" style="padding:16px 20px;gap:10px">
      <div class="row base"><div class="eyebrow">Now</div><div style="font-weight:600;font-size:16px">${esc(on.title)}</div><span class="spacer"></span><div class="muted">${left != null ? `${dur(left)} left` : ""}${on.location ? ` · ${esc(on.location)}` : ""}</div></div>
      <div class="bar" role="img" aria-label="${Math.round(pct)}% through"><div style="width:${pct}%"></div></div>
      ${n ? `<div class="timebar">Then ${esc(n.title)} at ${hm(n.starts_at)}</div>` : ""}
    </section>`;
  }
  // Time until the next thing drains over the last two hours.
  const pct = Math.min(100, Math.max(2, 100 * (1 - n.minutes_until / 120)));
  return `<section class="card" aria-label="Next" style="padding:16px 20px;gap:10px">
    <div class="row base"><div class="eyebrow">Next</div><div style="font-weight:600;font-size:16px">${esc(n.title)} in ${dur(n.minutes_until)}</div><span class="spacer"></span><div class="muted">${hm(n.starts_at)}${n.location ? `, ${esc(n.location)}` : ""}</div></div>
    <div class="bar" role="img" aria-label="${dur(n.minutes_until)} to go"><div style="width:${pct}%"></div></div>
    ${n.minutes_until <= 30 ? `<div class="timebar">Starts soon. Good moment to save and wrap up.</div>` : ""}
  </section>`;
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

function planCard(t, hidden) {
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

function alertsCard(alerts, more) {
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

function dayCard(d) {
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
      ctx.act({
        label: `Done: ${title}`,
        apply: () => store.hidden.tasks.add(id),
        send: () => ctx.queue("POST", `/tasks/${id}/done`),
        revert: { local: () => store.hidden.tasks.delete(id), send: () => api(`/tasks/${id}/reopen`, { method: "POST" }) },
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
function stepDone(ctx, id, n) {
  const { store, api } = ctx;
  const b = store.today?.focus?.id === id ? store.today.focus.breakdown : null;
  if (!b) return;
  const before = structuredClone(b);
  const rev = b.rev;
  ctx.act({
    label: "Step done",
    apply: () => {
      const s = b.steps[n - 1];
      if (!s || s.done_at) return;
      s.done_at = new Date().toISOString();
      b.steps_done++;
      const i = b.steps.findIndex((x) => !x.done_at);
      b.all_done = i < 0;
      b.step = i < 0 ? null : b.steps[i];
      b.step_index = i < 0 ? b.steps.length : i + 1;
      b.slot = null;
    },
    send: () => ctx.queue("POST", `/tasks/${id}/steps/${n}/done`, { rev }),
    revert: {
      local: () => {
        if (store.today?.focus?.id === id) store.today.focus.breakdown = before;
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
