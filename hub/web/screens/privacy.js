import { CATEGORY_LABEL, esc, hm, shortDay } from "../util.js";

// Pause, forget, what is kept and for how long, how sites are sorted, and what is connected.

const CONNECTOR = { "google.gmail": "Gmail", "google.calendar": "Calendar", "google.drive": "Drive" };

const GOOGLE = { connected: "Connected", reauth: "Needs signing in again", missing: "Not signed in", unconfigured: "Not set up" };

let extra = null; // { rules, defaults, places, health, sync }

async function load(ctx) {
  try {
    const [cats, places, health, sync] = await Promise.all([
      ctx.api("/activity/categories"),
      ctx.api("/places").catch(() => []),
      ctx.api("/health").catch(() => null),
      ctx.api("/sync/status").catch(() => null),
    ]);
    extra = { rules: cats.rules ?? [], places, health, sync };
  } catch (err) {
    ctx.reportError(err);
  }
  ctx.store.emit();
}

/** The header's Pause / Resume button. One tap pauses for an hour, with Undo. */
export function capture(action, _el, ctx) {
  const resume = () => ctx.api("/capture/resume", { method: "POST" });
  if (action === "resume") {
    resume().then(ctx.refresh).catch(ctx.reportError);
    return;
  }
  ctx.act({
    label: "Paused for 1 hour",
    send: () => ctx.queue("POST", "/capture/pause", { minutes: 60 }),
    revert: { send: resume },
  });
}

export function render(store) {
  const cap = store.today.capture;
  const tz = store.today.timezone;
  const paused = !cap.recording;
  const conn = extra?.sync?.connectors ?? [];
  return `<div class="grid">
    <div class="col">
      <section class="card" aria-label="Watching">
        <div class="row"><span class="dot ${paused ? "off" : ""}" aria-hidden="true"></span><h2>${paused ? `Paused${cap.paused_until ? ` until ${hm(cap.paused_until)}${cap.paused_until.slice(0, 10) !== store.today.now.slice(0, 10) ? ` ${esc(shortDay(cap.paused_until))}` : ""}` : ""}` : "Watching your screen and your own voice"}</h2></div>
        <p class="muted" style="margin:0">Everything stays on this Mac. Other people's voices are dropped. Password managers, private windows and banking sites are never recorded. Pausing here also pauses your iPhone.</p>
        <div class="row">
          ${
            paused
              ? `<button class="btn primary" type="button" data-action="cap-resume">Resume watching</button>`
              : `<button class="btn outline" type="button" data-action="cap-pause" data-min="15">15 min</button>
                 <button class="btn outline" type="button" data-action="cap-pause" data-min="60">1 hour</button>
                 <button class="btn outline" type="button" data-action="cap-pause" data-min="tomorrow">Until tomorrow</button>`
          }
        </div>
      </section>
      <section class="card" aria-label="Forget">
        <h2>Forget</h2>
        <p class="muted" style="margin:0">Deleted for good after 6 seconds, unless you tap Undo. You can also forget single rows on the Day screen.</p>
        <div class="row">
          <button class="btn outline" type="button" data-action="forget" data-what="minutes=15">Last 15 min</button>
          <button class="btn outline" type="button" data-action="forget" data-what="minutes=60">Last hour</button>
          <button class="btn outline" type="button" data-action="forget" data-what="date=${esc(store.today.day)}">All of today</button>
        </div>
      </section>
      <section class="card" aria-label="What is kept">
        <h2>What is kept</h2>
        <div class="setting"><span>Screen text and speech</span><span class="muted">${cap.retention?.raw_hours ?? 48} hours</span></div>
        <div class="setting"><span>Timeline of apps and sites</span><span class="muted">${cap.retention?.activity_days ?? 30} days</span></div>
        <div class="setting"><span>Last sample from the Mac</span><span class="muted">${cap.last_sample_at ? `${hm(cap.last_sample_at)}` : "none yet"}</span></div>
        <p class="muted small" style="margin:0">Time zone: ${esc(tz)}</p>
      </section>
    </div>
    <div class="col">
      <section class="card" aria-label="How sites are sorted">
        <h2>How apps and sites are sorted</h2>
        ${
          extra?.rules?.length
            ? extra.rules
                .map(
                  (r) => `<div class="setting"><span>${esc(r.pattern)} <span class="muted small">(${esc(r.match)})</span></span>
                  <span class="row"><span class="muted">${esc(CATEGORY_LABEL[r.category] ?? r.category)}</span>
                  <button class="btn plain small" type="button" data-action="rule-del" data-match="${esc(r.match)}" data-pattern="${esc(r.pattern)}" aria-label="Remove rule for ${esc(r.pattern)}">Remove</button></span></div>`,
                )
                .join("")
            : `<p class="empty" style="margin:0">Using the built-in rules.</p>`
        }
        <form class="row" data-form="rule">
          <label class="muted small" for="rule-pattern" style="width:100%">Add a rule, like "notion.so is Study"</label>
          <select name="match" aria-label="Match by"><option value="domain">Site</option><option value="app">App</option><option value="title">Title has</option></select>
          <input type="text" id="rule-pattern" name="pattern" placeholder="youtube.com" maxlength="200" style="flex:1;min-width:120px" autocomplete="off">
          <select name="category" aria-label="Category">${Object.entries(CATEGORY_LABEL).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select>
          <button class="btn outline small" type="submit">Add</button>
        </form>
      </section>
      <section class="card" aria-label="Places">
        <h2>Places</h2>
        ${
          extra?.places?.length
            ? extra.places
                .map(
                  (p) => `<div class="setting"><span>${esc(p.label)}</span><button class="btn plain small" type="button" data-action="place-del" data-label="${esc(p.label)}" aria-label="Remove ${esc(p.label)}">Remove</button></div>`,
                )
                .join("")
            : `<p class="empty" style="margin:0">No saved places yet. Your iPhone adds them.</p>`
        }
      </section>
      <section class="card" aria-label="Connected">
        <h2>Connected</h2>
        <div class="setting"><span>Google (Gmail, Calendar, Drive, read-only)</span><span class="muted">${esc(GOOGLE[extra?.health?.google ?? extra?.sync?.google] ?? "…")}</span></div>
        ${conn
          .filter((c) => c.enabled)
          .map((c) => `<div class="setting"><span>${esc(CONNECTOR[c.id] ?? c.id)}</span><span class="muted small">${c.last_error ? "having trouble, retrying" : c.last_ok ? `checked ${hm(c.last_ok)}` : "waiting"}</span></div>`)
          .join("")}
      </section>
    </div>
  </div>`;
}

export function onAction(action, el, ctx) {
  const { api } = ctx;
  switch (action) {
    case "cap-pause": {
      const m = el.dataset.min;
      const body = m === "tomorrow" ? { until: "tomorrow" } : { minutes: Number(m) };
      ctx.act({
        label: m === "tomorrow" ? "Paused until tomorrow morning" : `Paused for ${m === "60" ? "1 hour" : `${m} min`}`,
        send: () => ctx.queue("POST", "/capture/pause", body),
        revert: { send: () => api("/capture/resume", { method: "POST" }) },
      });
      return true;
    }
    case "cap-resume":
      api("/capture/resume", { method: "POST" }).then(ctx.refresh).catch(ctx.reportError);
      return true;
    case "forget": {
      const what = el.dataset.what;
      ctx.later({
        label: what.startsWith("date") ? "Forgetting all of today" : `Forgetting the last ${what === "minutes=60" ? "hour" : "15 min"}`,
        send: () => api(`/activity?${what}`, { method: "DELETE" }),
      });
      return true;
    }
    case "rule-del":
      api(`/activity/categories?match=${encodeURIComponent(el.dataset.match)}&pattern=${encodeURIComponent(el.dataset.pattern)}`, { method: "DELETE" })
        .then(() => load(ctx))
        .catch(ctx.reportError);
      return true;
    case "place-del":
      api(`/places/${encodeURIComponent(el.dataset.label)}`, { method: "DELETE" })
        .then(() => load(ctx))
        .catch(ctx.reportError);
      return true;
  }
  return false;
}

export function mount(el, ctx) {
  load(ctx);
  const onSubmit = (e) => {
    const form = e.target.closest("[data-form=rule]");
    if (!form) return;
    e.preventDefault();
    const f = new FormData(form);
    const pattern = f.get("pattern")?.toString().trim();
    if (!pattern) return;
    ctx
      .api("/activity/categories", { method: "PUT", body: { match: f.get("match"), pattern, category: f.get("category") } })
      .then(() => load(ctx))
      .catch(ctx.reportError);
  };
  el.addEventListener("submit", onSubmit);
  return () => el.removeEventListener("submit", onSubmit);
}
