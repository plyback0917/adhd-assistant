import type { GoogleAuth } from "./auth.js";
import type { Connector } from "../types.js";
import { friendlyTime } from "../../agent/plan.js";

const API = "https://www.googleapis.com/calendar/v3";
const WINDOW_DAYS = 14;
const CHANGE_ALERT_DAYS = 7;
const NEW_ALERT_HOURS = 48;

interface CalEvent {
  id: string;
  status?: string; // confirmed, tentative, cancelled
  summary?: string;
  location?: string;
  htmlLink?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  organizer?: { email?: string; self?: boolean };
  creator?: { self?: boolean };
  updated?: string;
}

function when(t: { dateTime?: string; date?: string } | undefined): string | null {
  if (!t) return null;
  if (t.dateTime) return new Date(t.dateTime).toISOString();
  if (t.date) return new Date(`${t.date}T00:00:00Z`).toISOString();
  return null;
}

export function calendarConnector(
  auth: GoogleAuth,
  opts: { intervalMs: number; timezone: () => string },
): Connector {
  return {
    id: "google.calendar",
    intervalMs: opts.intervalMs,
    enabled: () => auth.connected,
    async poll(ctx) {
      const { store } = ctx;
      const now = ctx.now();
      const initialized = store.getState("calendar.initialized") === "1";
      const list = await auth.fetchJson<{
        items?: Array<{ id: string; summary?: string; selected?: boolean; hidden?: boolean }>;
      }>(`${API}/users/me/calendarList?minAccessRole=reader`);
      const calendars = (list.items ?? []).filter((c) => c.selected !== false && !c.hidden);
      let seen = 0;
      let alerted = 0;
      for (const cal of calendars) {
        let pageToken: string | undefined;
        do {
          const u = new URL(`${API}/calendars/${encodeURIComponent(cal.id)}/events`);
          u.search = new URLSearchParams({
            timeMin: now.toISOString(),
            timeMax: new Date(now.getTime() + WINDOW_DAYS * 86400_000).toISOString(),
            singleEvents: "true",
            showDeleted: "true",
            maxResults: "250",
            ...(pageToken ? { pageToken } : {}),
          }).toString();
          const page = await auth.fetchJson<{ items?: CalEvent[]; nextPageToken?: string }>(u);
          for (const ev of page.items ?? []) {
            seen++;
            if (handleEvent(ev, cal.id, cal.summary ?? "", initialized)) alerted++;
          }
          pageToken = page.nextPageToken;
        } while (pageToken);
      }
      store.setState("calendar.initialized", "1");
      return `${calendars.length} calendar(s), ${seen} event(s) in the next ${WINDOW_DAYS} days, ${alerted} alert(s)`;

      function handleEvent(ev: CalEvent, calId: string, calName: string, alertsOn: boolean): boolean {
        const startsAt = when(ev.start);
        const endsAt = when(ev.end);
        const status = ev.status ?? "confirmed";
        const fingerprint = [startsAt, endsAt, ev.location ?? "", status].join("|");
        const { item, previous } = store.upsertItem({
          provider: "google",
          kind: "event",
          ext_id: `${calId}:${ev.id}`,
          title: ev.summary || "(busy)",
          url: ev.htmlLink ?? null,
          occurred_at: ev.updated ?? now.toISOString(),
          starts_at: startsAt,
          ends_at: endsAt,
          all_day: Boolean(ev.start?.date && !ev.start?.dateTime),
          location: ev.location ?? null,
          status,
          fingerprint,
          meta: { calendar: calName, organizer_self: Boolean(ev.organizer?.self) },
        });
        if (!alertsOn || !startsAt) return false;
        const hoursAway = (new Date(startsAt).getTime() - now.getTime()) / 3600_000;
        const tz = opts.timezone();
        const title = item.title;
        if (previous) {
          if (previous.fingerprint === fingerprint || hoursAway > CHANGE_ALERT_DAYS * 24) return false;
          const cancelled = status === "cancelled" && previous.status !== "cancelled";
          const moved = previous.starts_at !== startsAt;
          const what = cancelled
            ? `Cancelled: ${title}`
            : moved
              ? `Moved: ${title} is now ${friendlyTime(startsAt, tz)}`
              : `Changed: ${title}${ev.location && ev.location !== previous.location ? ` (now at ${ev.location})` : ""}`;
          return (
            ctx.alerts.raise({
              kind: "calendar",
              severity: hoursAway <= 48 ? "high" : "normal",
              title: what,
              body: previous.starts_at && moved ? `Was ${friendlyTime(previous.starts_at, tz)}` : null,
              url: ev.htmlLink ?? null,
              item_id: item.id,
              dedupe_key: `cal:${calId}:${ev.id}:${fingerprint}`,
            }) !== null
          );
        }
        // Something new that someone else put in the next two days.
        if (status === "cancelled" || ev.organizer?.self || ev.creator?.self || hoursAway > NEW_ALERT_HOURS) return false;
        return (
          ctx.alerts.raise({
            kind: "calendar",
            severity: "normal",
            title: `New: ${title}, ${friendlyTime(startsAt, tz)}`,
            body: ev.location ?? null,
            url: ev.htmlLink ?? null,
            item_id: item.id,
            dedupe_key: `cal:${calId}:${ev.id}:new`,
          }) !== null
        );
      }
    },
  };
}
