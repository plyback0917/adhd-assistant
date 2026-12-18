// Setup tab: notifications, location, places, Shortcuts, and unpairing.
import { currentPosition } from "./geo.js";
import { disablePush, enablePush, isStandalone, pushState } from "./push.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function mountSetup(el, { api, queue }) {
  const origin = location.origin;
  el.innerHTML = `
    ${isStandalone() ? "" : `<section class="ph-card ph-note"><b>Add to Home Screen first.</b> Tap Share, then Add to Home Screen, and open the assistant from there. Notifications only work that way.</section>`}
    <section class="ph-section">
      <h2>Notifications</h2>
      <p class="ph-muted">Reminders, flight changes, security emails and things due today, on your Lock Screen.</p>
      <p class="ph-push-state">Checking…</p>
      <div class="ph-row"><button class="ph-primary" data-act="push-on">Turn on</button><button data-act="push-test">Send a test</button><button data-act="push-off">Turn off</button></div>
      <p class="ph-msg ph-push-msg" role="status"></p>
    </section>
    <section class="ph-section">
      <h2>Location</h2>
      <label class="ph-toggle"><input type="checkbox" data-act="geo"> Send where I am when I open the app</label>
      <div class="ph-row"><input class="ph-place" placeholder="Name this place (e.g. hotel)" maxlength="80"><button data-act="place">Save here</button></div>
      <ul class="ph-list ph-places"></ul>
      <p class="ph-msg ph-geo-msg" role="status"></p>
    </section>
    <section class="ph-section">
      <h2>Shortcuts</h2>
      <p class="ph-muted">For arriving and leaving places in the background, and for a one-press voice note on the Action button.
      Each shortcut uses <b>Get Contents of URL</b> with method POST, header <code>Authorization</code> = <code>Bearer</code> + your phone key, and a JSON body.</p>
      <details><summary>Quick capture (Action button or Back Tap)</summary>
        <ol><li>New shortcut: <b>Dictate Text</b>.</li>
        <li><b>Get Contents of URL</b>: <code>${esc(origin)}/captures</code>, POST, JSON body <code>text</code> = Dictated Text.</li>
        <li>Settings &gt; Action Button &gt; Shortcut, or Accessibility &gt; Touch &gt; Back Tap.</li></ol>
        <p class="ph-muted">Say "remind me to … at 6" and it becomes a reminder.</p></details>
      <details><summary>Arrive / Leave (Automation tab)</summary>
        <ol><li>Automation &gt; New &gt; Arrive (pick the place) &gt; Run Immediately.</li>
        <li><b>Get Contents of URL</b>: <code>${esc(origin)}/phone/events</code>, POST, JSON <code>type</code> = <code>arrive</code>, <code>value</code> = the place name.</li>
        <li>Same again for Leave with <code>type</code> = <code>leave</code>.</li></ol></details>
      <div class="ph-row"><button data-act="copy-url">Copy address</button><button data-act="copy-key">Copy phone key</button></div>
      <p class="ph-msg ph-copy-msg" role="status"></p>
    </section>
    <section class="ph-section">
      <h2>This phone</h2>
      <p class="ph-muted ph-device">…</p>
      <button data-act="unpair">Disconnect this phone</button>
    </section>`;

  const $ = (s) => el.querySelector(s);
  const say = (sel, text) => ($(sel).textContent = text);

  async function showPush() {
    const s = await pushState().catch(() => "off");
    const words = {
      on: "On.",
      off: "Off.",
      denied: "Blocked. Allow them in Settings > Notifications > Assistant.",
      "needs-home-screen": "Open from the Home Screen to turn these on.",
      unsupported: "Needs iOS 16.4 or newer.",
    };
    say(".ph-push-state", words[s] ?? s);
  }

  async function showPlaces() {
    try {
      const places = await api("/places");
      $(".ph-places").innerHTML = places.map((p) => `<li><span>${esc(p.label)}</span><span class="ph-muted">${p.radius_m} m</span></li>`).join("");
    } catch {
      /* offline */
    }
  }

  async function showDevice() {
    try {
      const me = await api("/phone/me");
      say(".ph-device", me.device ? `Connected as “${me.device.name}” since ${new Date(me.device.created_at).toLocaleDateString()}. Mac time zone: ${me.timezone}.` : "Connected.");
      if (!me.push_ready) say(".ph-push-msg", "Notifications aren't set up on the Mac yet.");
    } catch {
      say(".ph-device", "Can't reach the Mac right now.");
    }
  }

  const geo = $('[data-act="geo"]');
  geo.checked = localStorage.getItem("geo.enabled") === "1";

  el.addEventListener("click", async (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (!act || act === "geo") return;
    try {
      if (act === "push-on") {
        await enablePush(api);
        say(".ph-push-msg", "Notifications are on.");
      } else if (act === "push-test") {
        const r = await api("/push/test", { method: "POST", body: {} });
        say(".ph-push-msg", r.sent ? "Sent. It should appear in a few seconds." : "No phone is subscribed yet. Tap Turn on first.");
      } else if (act === "push-off") {
        await disablePush(api);
        say(".ph-push-msg", "Notifications are off.");
      } else if (act === "place") {
        const label = $(".ph-place").value.trim();
        if (!label) return $(".ph-place").focus();
        say(".ph-geo-msg", "Finding you…");
        const fix = await currentPosition();
        await api("/places", { method: "PUT", body: { label, lat: fix.lat, lon: fix.lon, radius_m: Math.max(100, Math.min(500, fix.accuracy_m * 2)) } });
        await queue("POST", "/location", { device: "iphone", ...fix, at: new Date().toISOString() });
        $(".ph-place").value = "";
        say(".ph-geo-msg", `Saved “${label}”.`);
        void showPlaces();
      } else if (act === "copy-url") {
        await navigator.clipboard.writeText(origin);
        say(".ph-copy-msg", "Address copied.");
      } else if (act === "copy-key") {
        await navigator.clipboard.writeText(localStorage.getItem("hub.token") || "");
        say(".ph-copy-msg", "Phone key copied. Keep it private: it lets a shortcut add notes and pause tracking.");
      } else if (act === "unpair") {
        if (!confirm("Disconnect this phone from the Mac? You'll need a new code to connect again.")) return;
        await disablePush(api).catch(() => {});
        localStorage.removeItem("hub.token");
        location.reload();
      }
    } catch (err) {
      const where = act.startsWith("push") ? ".ph-push-msg" : act === "place" ? ".ph-geo-msg" : ".ph-copy-msg";
      say(where, err.message === "Failed to fetch" ? "Can't reach the Mac right now." : err.message);
    }
    if (act.startsWith("push")) void showPush();
  });

  geo.addEventListener("change", async () => {
    localStorage.setItem("geo.enabled", geo.checked ? "1" : "0");
    if (!geo.checked) return say(".ph-geo-msg", "Location off.");
    try {
      const fix = await currentPosition();
      await queue("POST", "/location", { device: "iphone", ...fix, at: new Date().toISOString() });
      say(".ph-geo-msg", "Location on. Sent once now, then each time you open the app (at most every 10 minutes).");
    } catch (err) {
      geo.checked = false;
      localStorage.setItem("geo.enabled", "0");
      say(".ph-geo-msg", err.message);
    }
  });

  void showPush();
  void showPlaces();
  void showDevice();
}
