// Capture tab: say or type a thought and it's saved, even with the Mac asleep.
// "Remind me ..." with a time becomes a Lock Screen reminder; anything else is a note the
// assistant reads (a promise in it becomes a task).
import { newId } from "./outbox.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (iso) =>
  new Date(iso).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });

function chipTime(id) {
  const d = new Date();
  if (id === "1h") return new Date(d.getTime() + 3600_000);
  if (id === "evening") {
    d.setHours(19, 0, 0, 0);
    return d > new Date() ? d : new Date(Date.now() + 3600_000);
  }
  if (id === "tomorrow") {
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d;
  }
  return null;
}

export function mountCapture(el, { api, queue, outbox }) {
  el.innerHTML = `
    <section class="ph-card ph-capture">
      <textarea rows="4" placeholder="What's on your mind? Tap the mic on the keyboard to talk." aria-label="Note"></textarea>
      <div class="ph-seg" role="radiogroup" aria-label="Kind">
        <button type="button" data-kind="note" aria-pressed="true">Note</button>
        <button type="button" data-kind="remind" aria-pressed="false">Remind me</button>
      </div>
      <div class="ph-chips" hidden>
        <button type="button" data-chip="1h">In 1 hour</button>
        <button type="button" data-chip="evening">This evening</button>
        <button type="button" data-chip="tomorrow">Tomorrow 9:00</button>
        <label class="ph-chip-pick">Pick<input type="datetime-local"></label>
      </div>
      <p class="ph-muted ph-when" hidden></p>
      <button class="ph-primary ph-save" type="button">Save</button>
      <p class="ph-saved" role="status" aria-live="polite"></p>
    </section>
    <section class="ph-section">
      <h2>Reminders</h2>
      <ul class="ph-list ph-reminders"><li class="ph-muted">Loading…</li></ul>
    </section>
    <section class="ph-section">
      <h2>Recent notes</h2>
      <ul class="ph-list ph-notes"></ul>
    </section>`;

  const ta = el.querySelector("textarea");
  const chips = el.querySelector(".ph-chips");
  const whenEl = el.querySelector(".ph-when");
  const saved = el.querySelector(".ph-saved");
  const picker = el.querySelector('input[type="datetime-local"]');
  let kind = "note";
  let at = null;

  const setKind = (k) => {
    kind = k;
    el.querySelectorAll("[data-kind]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.kind === k)));
    chips.hidden = k !== "remind";
    showWhen();
  };
  const showWhen = () => {
    whenEl.hidden = kind !== "remind";
    whenEl.textContent = at ? `Goes off ${fmt(at.toISOString())}` : "Say the time in the text (\"at 5\", \"in 20 minutes\") or pick one. Otherwise: in 1 hour.";
  };
  el.querySelectorAll("[data-kind]").forEach((b) => b.addEventListener("click", () => setKind(b.dataset.kind)));
  el.querySelectorAll("[data-chip]").forEach((b) =>
    b.addEventListener("click", () => {
      at = chipTime(b.dataset.chip);
      el.querySelectorAll("[data-chip]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      showWhen();
    }),
  );
  picker.addEventListener("change", () => {
    at = picker.value ? new Date(picker.value) : null;
    el.querySelectorAll("[data-chip]").forEach((x) => x.setAttribute("aria-pressed", "false"));
    showWhen();
  });
  // Typing "remind me" switches to a reminder by itself.
  ta.addEventListener("input", () => {
    if (/^\s*remind me\b/i.test(ta.value) && kind !== "remind") setKind("remind");
  });

  el.querySelector(".ph-save").addEventListener("click", async () => {
    const text = ta.value.trim();
    if (!text) return ta.focus();
    const body = {
      client_id: newId(),
      kind,
      text,
      remind_at: kind === "remind" && at ? at.toISOString() : null,
      occurred_at: new Date().toISOString(),
    };
    await queue("POST", "/captures", body);
    ta.value = "";
    at = null;
    picker.value = "";
    setKind("note");
    await outbox.flush();
    const left = (await outbox.pending()).filter((i) => i.path === "/captures").length;
    saved.textContent = left ? "Saved on the phone. It'll reach the Mac when it's awake." : "Saved.";
    setTimeout(() => (saved.textContent = ""), 4000);
    void refresh();
  });

  const remList = el.querySelector(".ph-reminders");
  const noteList = el.querySelector(".ph-notes");
  async function refresh() {
    const pending = (await outbox.pending()).filter((i) => i.path === "/captures").map((i) => i.body);
    let reminders = [];
    let notes = [];
    try {
      [reminders, notes] = await Promise.all([api("/reminders"), api("/captures?limit=10")]);
    } catch {
      /* offline: show what's waiting */
    }
    const waitingRem = pending.filter((p) => p.kind === "remind");
    remList.innerHTML =
      [
        ...waitingRem.map((p) => `<li><span>${esc(p.text)}</span><span class="ph-muted">waiting to sync</span></li>`),
        ...reminders.map(
          (r) => `<li data-id="${r.id}">
            <span>${esc(r.text)}<br><small class="${r.fired_at ? "ph-soon" : "ph-muted"}">${r.fired_at ? "Went off " : ""}${fmt(r.fire_at)}</small></span>
            <span class="ph-actions"><button data-act="snooze">+1 h</button><button data-act="done">Done</button></span></li>`,
        ),
      ].join("") || `<li class="ph-muted">Nothing set. Try "Remind me to call home at 6".</li>`;
    const waitingNotes = pending.filter((p) => p.kind !== "remind");
    noteList.innerHTML =
      [
        ...waitingNotes.map((p) => `<li><span>${esc(p.text)}</span><span class="ph-muted">waiting</span></li>`),
        ...notes.filter((n) => n.kind === "note").map((n) => `<li><span>${esc(n.text)}</span><span class="ph-muted">${fmt(n.occurred_at)}</span></li>`),
      ].join("") || `<li class="ph-muted">Notes you save show up here.</li>`;
  }
  remList.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const id = btn.closest("li").dataset.id;
    btn.closest("li").remove();
    if (btn.dataset.act === "done") await queue("POST", `/reminders/${id}/done`);
    else await queue("POST", `/reminders/${id}/snooze`, { minutes: 60 });
    setTimeout(refresh, 500);
  });

  const off = outbox.onChange(() => void refresh());
  void refresh();
  setKind("note");
  // Opened from the Quick capture shortcut or a reminder: ready to type.
  setTimeout(() => ta.focus(), 50);
  return () => off();
}
