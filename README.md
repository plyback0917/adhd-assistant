# ADHD Assistant

An always-on personal assistant for people with ADHD. It watches what happens on your
devices, works out what needs you, and plans your day, without you typing tasks in.

Plan: [Always-on ADHD assistant: architecture and MVP plan](https://claude.ai/artifact/1QyfhthnbwysvCQj446VZL)

## What's here (phase 1: hub + Mac)

| Folder | What it is |
| --- | --- |
| `hub/` | TypeScript service that stores activity, tracks tasks and deadlines, syncs QMplus, triages events with Claude and writes the morning plan |
| `mac/` | Swift menu-bar app that reads screen activity from [Screenpipe](https://screenpi.pe), filters out private apps, and streams it to the hub |

```
Screenpipe (local capture) -> Mac app (filter, group) -> hub /events -> triage -> tasks
QMplus calendar link ---------------------------------> hub (every 2h) ----------> tasks
Gmail / Google Calendar / Drive (read-only) ----------> hub (5/10/30 min) -> rules -> alerts + triage -> tasks
                                                         hub /plan/today -> morning plan
```

## Run the hub

```bash
cd hub
npm install
cp .env.example .env      # fill in HUB_TOKEN and MOODLE_ICAL_URL
ant auth login            # or set ANTHROPIC_API_KEY
set -a; . ./.env; set +a
npm start                 # http://localhost:8787
npm test                  # unit tests, no API calls
```

Endpoints (all need `Authorization: Bearer $HUB_TOKEN` except `/health`):

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/events` | Batch of captured activity from a device |
| GET | `/tasks` | Open tasks with their latest resume point |
| POST | `/tasks/:id/done` | Mark a task done |
| POST | `/resume-points` | Save where you left off on a task |
| GET | `/plan/today` | Write today's plan |
| POST | `/sync/moodle` | Pull QMplus deadlines now |
| GET | `/alerts?unseen=1` | Things that need a look (flight changes, security notices, expiring accounts, due today) |
| POST | `/alerts/:id/seen` | Dismiss an alert |
| GET | `/schedule?days=2` | Upcoming calendar events |
| POST | `/sync/google` | Check Gmail, Calendar and Drive now |
| GET | `/sync/status` | Last run and error for each account sync |
| GET | `/auth/google/start` | Connect Google (open in a browser on the Mac; no token, this Mac only) |
| POST | `/activity/spans` | What's on screen: app, window, site, idle, locked, asleep (from the Mac tracker) |
| POST | `/activity/visits` | New browser history (Chrome; Safari with Full Disk Access) |
| POST | `/activity/speech` | Your own speech, transcribed on the Mac |
| POST | `/location` | Where you are (`lat`/`lon` or a `place` name) |
| GET/PUT/DELETE | `/places` | Named places (home, library, uni) with a radius |
| POST | `/phone/events` | iPhone Shortcuts: `app_open`, `app_close`, `arrive`, `leave`, `focus_on`, `focus_off`, `charger_on`, `sleep`, `wake` |
| GET | `/activity/timeline?date=` | The day as one list of sessions with categories |
| GET | `/activity/summary?date=` | Screen time, focus vs distraction, switches, longest focus, late night |
| GET | `/activity/daily?date=` | The evening summary text |
| GET | `/activity/now` | Recording state and the current best guess |
| GET | `/guesses?date=` / POST `/guesses/:id/answer` | Guesses with confidence; answer yes/no or in words |
| GET/PUT/DELETE | `/activity/categories` | Your own category rules (e.g. title "lecture" -> study) |
| POST | `/capture/pause` `{minutes}` or `{until:"tomorrow"}` / `/capture/resume` / GET `/capture/state` | Pause everything |
| DELETE | `/activity?date=` or `/activity?minutes=15` | Forget a day, or the last N minutes |

## Connecting accounts (no terminal)

The first time the Mac window opens it walks through a few steps, one button each, and the
**Connections** tab keeps one button per account afterwards. The web app asks the hub
(`GET /setup/status`, `POST /setup/:id/start`) and follows the answer: open a sign-in page in the
browser (Google), ask the Mac app (QMplus sign-in window that catches Moodle's
`moodlemobile://token=…` link, System Settings privacy panes, opening Tailscale), or show a QR code
(iPhone). When a sign-in expires, Now shows one "Reconnect" card and an alert opens Connections.

| Method | Path | What |
|---|---|---|
| GET | `/setup/status` | Every connection, its state and next step (phones may read) |
| POST | `/setup/:id/start` | `google`, `moodle`, `tailscale`, `phone`: what to do next |
| POST | `/setup/moodle/finish` `{url}` | The Mac app hands over the QMplus app link |
| POST | `/setup/permissions/report` `{accessibility}` | The Mac app's own permission state |
| POST | `/setup/:id/disconnect` / `/setup/onboarded` | Sign out of Google or QMplus / first-run done |

## iPhone (Home Screen web app)

The phone uses the same web app as the Mac window, served by the hub at `/app/` and reached
privately over [Tailscale](https://tailscale.com). No App Store or Xcode needed.

1. On the Mac: open the Assistant window, go to **Connections**. Tap **Get Tailscale** if it isn't
   installed, sign in, then **Turn on** (the hub runs `tailscale serve` and saves the phone address
   and Web Push keys in `hub/data/setup.json`; `scripts/setup-phone.sh` still works too).
2. Tap **Show code** under iPhone and point the iPhone's camera at the QR code (Tailscale on, same
   account). In Safari tap Share > Add to Home Screen and open it from the Home Screen: it pairs by
   itself.
3. In the app's Setup tab: turn on notifications, and location if you want it.

What it does: quick notes and "remind me ..." (keyboard dictation, or the Quick capture shortcut on
the Action button), Lock Screen notifications for reminders, travel, security, money, deadlines and
due-today (`PUSH_KINDS`, `PUSH_DETAIL=title|generic` to hide text), location while open, saved
places, pause. Anything done offline waits in the phone and syncs when the Mac is reachable.

Limits: the Mac must be awake for notifications to go out (reminders missed while it slept arrive
as "Missed"); web apps can't track location in the background, so arrive/leave comes from Shortcuts
automations posting to `/phone/events`.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/pair` | Pairing code (this Mac only) |
| POST | `/pair/claim` | Phone swaps the code for its own token |
| GET/DELETE | `/devices`, `/devices/:id` | Paired phones; unpair one (Mac token only) |
| POST/GET | `/captures` | Note or "remind me" (`client_id` makes retries safe) |
| GET | `/reminders` · POST `/reminders/:id/done|undone|snooze` | Reminders |
| GET | `/push/key` · POST `/push/subscribe|unsubscribe|test` | Lock Screen notifications |

A paired phone can only use the routes in `hub/src/phone/scope.ts` (its day, ticks, capture,
pause), never raw screen text, speech, the timeline or browser history.

## Connect Google (once)

1. In Google Cloud: create a project, enable the Gmail, Google Calendar and Google Drive APIs,
   set the OAuth consent screen to External and **publish it** (in Testing mode Google expires
   the sign-in every 7 days), and create an OAuth client of type **Desktop app**.
2. Put its id and secret in `hub/.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, restart the hub.
3. Open <http://127.0.0.1:8787/auth/google/start> on the Mac, choose your account, then
   "Advanced > Go to … (unsafe)" (it's your own unverified app) and Allow.

Access is read-only (`gmail.readonly`, `calendar.readonly`, `drive.metadata.readonly`). The token
is stored in `hub/data/google-token.json` (mode 600). If Google revokes it (password change,
6 months unused) the menu shows "Reconnect Google".

How mail is handled: Promotions, Social and newsletters are skipped. Rules catch travel changes,
security notices, payment problems, things expiring and deadlines, and alert straight away.
Everything else that looks personal (and anything from `UNIVERSITY_DOMAINS`) goes to the local
model, a few per poll, which turns requests into tasks. Calendar moves and cancellations in the
next 7 days alert; meetings never become tasks. Notifications: at most 3 per 10 minutes, and
between 23:00 and 07:00 only travel and security alerts pop up. They only fire while the Mac is awake.

## Getting to know you (first launch)

Nothing to fill in. The first time the hub runs it sweeps everything that's already connected and
builds a starting picture: the people you're in touch with, courses and deadlines, routines
(lectures, when you usually start and wind down), places, ongoing projects, things you promised,
messages and emails that look like they're waiting on you, and the apps and services you use.

| Source | What's read | Kept |
| --- | --- | --- |
| Gmail | last 12 months, headers and Gmail's snippet (no bodies), promotions and social skipped | who, when, subject; snippets deleted when the sweep ends |
| Google Calendar | 6 months back and ahead, all your calendars except holidays | title, time, place, attendees |
| Google Drive | file list for the last 12 months, folder names | names and dates |
| Google Contacts, Tasks | saved and "other" contacts, open tasks | names, emails, phone numbers, task titles |
| QMplus | deadlines the hub already syncs | |
| Messages (iMessage, SMS) | last 12 months | who, when, direction, and cues like "asked a question" or "said I'll"; **never the text** |
| Apple Notes | titles and folders | **never note bodies**; locked notes skipped |
| Contacts on this Mac | names for phone numbers and emails | |
| Files | documents in Documents, Desktop and Downloads you opened in the last 6 months (Spotlight) | names, folders, dates; never contents |
| Browser history | Chrome, Brave, Edge, Arc, Safari, last 90 days | one row per site per day; banks, health and other excluded sites dropped |
| Apps | names of installed apps | |
| Screenpipe | last 30 days | app and window names per day; never screen text |

It is gentle on the Mac: one small step at a time at low priority, quick while the Mac is idle,
locked or charging, slow while you're using it, and it stops below 30% battery, when the Mac is
busy, or when recording is paused. Everything is resumable: restarts, sleep and lost Wi-Fi just
pick up where it left off. The local model is used only for a few small questions (how you know
your top people, whether an email really waits on you), at most `BOOTSTRAP_LLM_PER_HOUR` times an
hour and only while the Mac is idle with enough charge. It runs again every week for anything new.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/bootstrap/status` | Progress per source, counts of what was found, a few highlights |
| POST | `/bootstrap/pause` / `/bootstrap/resume` | Pause or resume it |
| POST | `/bootstrap/restart` | Forget what it found and start over |
| GET | `/bootstrap/profile?kind=person` | What it concluded (person, commitment, course, deadline, routine, place, project, open_loop, service), with evidence |
| GET | `/bootstrap/services` | Services you seem to use and how the assistant can read each |

**One Google sign-in covers everything**: Gmail, Calendar, Drive, Contacts and Tasks, all read-only.
If you connected Google before Contacts and Tasks were added, the menu shows "One more Google
sign-in"; it's the same account. In Google Cloud, also enable the **People API** and the
**Google Tasks API** for the project.

**Messages, Notes, Safari and Contacts need Full Disk Access** for the program running the hub.
Until it's granted those sources show "Needs Full Disk Access" and everything else carries on; once
granted they're read automatically within a few hours (or at the next hub restart). Grant it in
System Settings > Privacy & Security > Full Disk Access to the real `node` binary
(`realpath $(which node)`); a Homebrew upgrade of Node changes that path.

## Run the Mac app

1. Install and start [Screenpipe](https://screenpi.pe) and grant it Screen Recording and Accessibility.
   Copy its local API key.
2. `cd mac && swift run` (or open `Package.swift` in Xcode and press Run). Requires macOS 14+.
3. Open Settings from the menu-bar icon: hub URL, hub token, Screenpipe key.

Capture runs every 60 seconds. Password managers, banking and private browser windows are
skipped by default; edit the lists in Settings. Pause from the menu bar at any time.

## The main app

Click the menu-bar icon, then **Open Assistant**. The window is the hub's web app
(`http://127.0.0.1:8787/app/`), the same screens the iPhone uses:

- **Now**: the time, what it thinks you're doing, one focus task with its next small step and
  where you left off, how long until the next event, one yes/no question when it's unsure,
  today's plan, heads-up alerts and a neutral "day so far" bar.
- **Day**: the day as a list, with each guess to confirm or correct, and Forget on any row.
- **Privacy**: pause, forget, what is kept and for how long, how apps and sites are sorted,
  places and connected accounts.

Every tap works at once and can be undone for 6 seconds; there are no "are you sure" dialogs.
Forgetting waits those 6 seconds before deleting. Keys: Cmd-1/2/3 switch screens, Y and N
answer the question, R refreshes, Cmd-Z undoes.

The screens read `GET /today`, which answers from the database without calling the model. The
plan is written in the background (`POST /plan/refresh`, or by itself the first time the app is
opened after 6am) and stored, so it shows instantly afterwards. To try the app with made-up data:
`cd hub && npx tsx scripts/demo-ui.ts`, then open `http://127.0.0.1:8799/app/#token=demo`.

## Always-on tracking

The assistant watches what you do, see, say and where you go, so it can work out what you're
up to and help without you typing anything in.

| What | How | Cost to the Mac |
| --- | --- | --- |
| App, window title, website, idle, lock, sleep | Native tracker in the Mac app: app switches arrive as events, a 5 s timer reads the title (30 s when idle, stopped while the screen sleeps) | Near zero |
| Browser history | Chrome's history file (Safari with Full Disk Access), read only when it changed | Near zero |
| Screen text | Screenpipe in `low_impact` mode: captures on change, OCR at 1280 px, media kept 2 days | Low |
| Speech | Screenpipe, microphone only, silence skipped, Whisper turbo (quantized) on the GPU in batches. Only the voice named as yours is kept; other people and the Mac's own sound are dropped | Moderate while talking, none in silence |
| Place | iPhone Shortcuts automations (arrive/leave a place) | None on the Mac |
| Phone apps, focus, charger | iPhone Shortcuts automations | None on the Mac |

**Guessing.** Every minute the hub combines the clues: window and site, screen text, your own
speech, place, the calendar, the phone and your open tasks. Rules go first (a document title and
something you said that both match a task is 90% sure). The local model only runs when the
picture changed, the rules are under 80% sure, at most every 5 minutes, and not on low battery.
Each guess has a confidence. Under 60% it asks one quick yes/no in the menu (daytime, at most
every 30 minutes, never in the middle of a focus stretch), and your answers become examples
for later guesses.

**Nudges.** 25 of the last 30 minutes on one distracting site while a class is on or something
is due within 48 h; 90 minutes without a break; still on the laptop after 00:30. At 21:00, a
one-line summary of the day. The morning plan uses yesterday's focus pattern to size work blocks.

**Control.** The menu-bar icon is a red dot while recording and a pause sign when paused. Pause
15 min, 1 h or until 7am, from the Mac or the iPhone (the pause is kept by the hub and survives
restarts; nothing captured during a pause is kept). "Forget the last 15 minutes" deletes it
everywhere. Screenpipe keeps its own 2-day local recording even while paused.

### First run on the Mac

1. Restart Screenpipe with `scripts/start-screenpipe.command` and allow **Microphone** for Terminal.
2. In the menu, a "Which voice is yours?" list appears after you've talked a bit. Tap your line once.
3. Settings > "Turn on" Accessibility for window titles (the app works without it, app names only).

### iPhone (Shortcuts)

The hub stays on 127.0.0.1. To reach it from the phone, install Tailscale on the Mac and the
iPhone and run `tailscale serve --bg 8787` on the Mac; the phone then uses
`https://<mac-name>.<tailnet>.ts.net`. In Shortcuts > Automation, create personal automations
(Run Immediately, notifications off), each running "Get Contents of URL":
POST `<url>/phone/events`, header `Authorization: Bearer <PHONE_TOKEN>`, JSON body
`{"type":"arrive","value":"library"}` (or `leave`, `app_open` with the app name, `focus_on`, `charger_on`, `sleep`, `wake`).
Add places once with `PUT /places {"label":"library","lat":51.5246,"lon":-0.0405}`.

## Life memory

A long-term, searchable memory of your life, built from what the hub already captures, all on
this Mac. Raw screen text and speech are still deleted after 48 hours; before that happens they
are distilled into memories that you keep.

- **Memory bubbles (episodes).** Every 15 minutes the hub cuts the finished part of the timeline
  into stretches of 5 to 60 minutes (split at breaks, place changes, calendar events and 60
  minutes). Each one gets a rule-written title and summary at once. Later, when the Mac is idle
  or charging (or at 3am, or when raw data is about to expire), the local model rewrites it:
  a short summary, people, topics, things you said or decided, promises, and where you left off.
  Names and promises the model can't point to in the captured words are thrown away.
- **People, places, topics** link the memories (`GET /memory/entities`, a person page with
  when you last met and what you owe them).
- **Commitments.** "I'll / I need to" said out loud and requests in mail become commitments
  linked to the same tasks (no duplicates). Undated promises older than two days get one
  digest at 10:00; arriving somewhere reminds you of promises tied to that place or the people
  you usually see there.
- **Recall.** `POST /memory/recall {"q":"what did I say about the essay?"}` searches (keywords
  with FTS5, plus meaning with a small local embedding model, `ollama pull nomic-embed-text`,
  about 270 MB; it falls back to keywords if that's missing) and the local model answers in
  a few sentences, citing memory ids. `GET /memory/search?q=` gives results only, no model.
  Understands "today", "yesterday", "last week", weekday names, 오늘, 어제, 이번 주.
- **Light.** One model call per memory, only while you are away from the Mac or charging,
  at most 6 per run and 60 a day; urgent jobs (your plan, a recall question) always go first.
- **Portable.** `GET /memory/export?format=md` (or JSON) and `GET /memory/context` (a compact
  "about me" block to paste into any AI app).
- **Other AI apps (MCP).** `scripts/start-mcp.sh` is an MCP server with tools `search_memory`,
  `recall`, `get_day`, `list_commitments`, `get_profile`, `add_memory` (and `forget` only with
  `MEMORY_MCP_ALLOW_FORGET=1`). It talks to the hub with `MEMORY_TOKEN`, which can reach
  `/memory` and `/commitments` and nothing else. Claude Desktop (`claude_desktop_config.json`):

  ```json
  { "mcpServers": { "life-memory": { "command": "/Users/<you>/adhd-assistant/scripts/start-mcp.sh" } } }
  ```

  Claude Code: `claude mcp add life-memory -- ~/adhd-assistant/scripts/start-mcp.sh`.
- **On the go.** An iPhone Shortcut "Remember this" (Action Button or Siri: Dictate Text, then
  POST `<url>/memory/note` with `PHONE_TOKEN` and `{"text":"..."}`) saves a memory from anywhere.
  The phone token can add notes but never read memory.
- **Forgetting.** `DELETE /memory/episodes/E12` (add `?raw=1` to also wipe the capture behind
  it), `DELETE /memory?date=`, `DELETE /memory?entity=<id>` (a person and every memory that
  mentions them), `PATCH /memory/episodes/E12 {"pinned":true}` to keep one forever.
  `DELETE /activity` also forgets the memories in that range.

## Task breakdown

Every open task gets a short list of very small steps (`hub/src/breakdown`). It is built around where ADHD gets in the way, not around generic productivity advice:

- **Starting.** Step 1 is always a 2-minute starter that needs no decision ("Open the brief and highlight the word count"). Opening the task's page or your old tabs counts as that step. "Stuck" puts an even smaller start in front; after a few, it suggests asking someone.
- **Time blindness.** Each step has minutes (5 to 25, never more). The total is padded 1.5x to 2.25x for the planning fallacy, and a "Start by" day is worked out backwards from the deadline using the free gaps in your calendar (at most 90 min of task work a day). The Now card says when the next step fits ("You have 52 min before Databases lecture. This fits.").
- **Working memory.** One visible next step, "Done when" for each, and every finished step writes a resume point ("Step 3 of 9: ...").
- **Vague tasks.** Word count, format, referencing style, hand-in route and weighting are pulled from the brief by rules and shown as "Done means"; "What you need" lists the links and files.
- **Energy.** Steps are tagged high or low focus; high-focus steps are suggested for 10am to 1pm, low ones for other gaps.

Templates by task type (essay/report, problem sheet, quiz, reading, exam revision, presentation, admin, other) give a step list instantly with no model. When a task has a brief (`tasks.details`, filled by the QMplus reader), the local model rewrites the steps to name the real document and question: one background call per task, only when the Mac is idle (or the task is due within 48 hours or was asked for), at most 6 an hour (2 while you use the Mac), never on low battery. Anything it writes with a number that isn't in the brief is thrown away, and if it fails the template stays.

Routes: `GET /tasks/:id/breakdown`, `POST|DELETE /tasks/:id/steps/:n/done`, `POST /tasks/:id/steps/:n/split` ("Too big"), `POST /tasks/:id/stuck`, `POST /tasks/:id/breakdown/undo`, `POST /tasks/:id/breakdown/refresh`. Other parts of the hub call `requestBreakdown(taskId)` from `hub/src/breakdown/index.ts`. Settings: `BREAKDOWN_MODEL=0` (rules only), `BREAKDOWN_MAX_PER_HOUR`, `BREAKDOWN_DAILY_MINUTES`, `BREAKDOWN_DAY_START`/`_END`, `BREAKDOWN_HIGH_FOCUS=10-13`.

## Knowing what's done, chats and background reading

**What's done.** Whenever the assistant closes a task by itself it keeps the proof: QMplus showing
"Submitted", a receipt or confirmation email, a reply or file you sent (Gmail sent mail, WhatsApp,
Messages), a page saying "Submitted for grading", or an appointment whose time has passed. The Done
screen (More, then Done) lists each one with where it saw it and an Undo. Undo (or Reopen anywhere)
sticks: the same sign never closes that task again. When a sign is weak it asks one "Did you finish
...?" instead (at most 3 a day, 09:00-22:00, never during a focus block). `GET /completions`,
`POST /completions/:id/answer {answer: yes|no}`, `POST /completions/:id/undo`.

**WhatsApp and Messages.** The hub reads the WhatsApp Mac app's own database
(`~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite`) and Messages'
`chat.db`, read-only, every 5 minutes and only when they changed. Install WhatsApp for Mac and link it
to your phone once; Full Disk Access for node covers the rest. Chats with a request, a promise, a time
or a link go to the local model; what you said you'd do becomes a promise, what others ask becomes a
request, and what you send closes the matching promise. It never sends anything and keeps no message
text (only a quote of up to 160 characters on a task). Settings: `WHATSAPP_ENABLED`, `IMESSAGE_LIVE`,
`MESSAGES_POLL_MINUTES`, `MESSAGES_LLM_PER_HOUR`.

**Background reading.** A hidden Google Chrome window (playwright-core, your installed Chrome, its own
profile in `data/browser-profile`) reads pages on sites you signed into once from Connections ("Sign in
once" opens a Chrome window; sign in, close it). It fills in tasks' briefs from the page they link to,
re-checks pages of tasks due within a week for "Submitted"/"Paid", and watches pages you ask it to
(`POST /browser/watch {url}`). Read-only by design: only GET requests, never leaves the site, refuses
links that look like actions (sign out, unsubscribe, confirm, RSVP, pay), stops and asks you to sign in
again when a site signs it out, and never reads Google, Apple, WhatsApp or banking sites. At most 8 pages
every 30 minutes and 40 a day, never on battery below 30%. Page text is not kept (only a hash), except
as a task's brief. `GET /browser/status`. Settings: `BROWSER_ENABLED`, `BROWSER_BATCH_MINUTES`,
`BROWSER_MAX_PAGES_PER_DAY`, `BROWSER_PROFILE_DIR`.

## Privacy

- Everything stays on this Mac: Screenpipe, the hub and the model all run locally. The hub listens on 127.0.0.1 only.
- Password managers, banking and health sites, and private browser windows are never recorded
  (Mac filters first, the hub checks again). URLs are stored without query strings.
- Speech: only your own voice is kept; other people's speech is dropped before it reaches the hub.
- Raw screen text and speech are deleted after 48 hours; the timeline after 30 days
  (`RAW_RETENTION_HOURS`, `ACTIVITY_RETENTION_DAYS`). Deleted rows are overwritten on disk.
  Keep FileVault on (`fdesetup status`) so the database is encrypted at rest.
- Screen text is filtered and grouped on the Mac before it is sent; screenshots never leave the Mac.
- Memories are kept until you delete them (`MEMORY_RETENTION_DAYS` to expire them). They are
  short summaries, but they can quote things you said (promises, decisions), so "speech is
  deleted after 48 hours" applies to the raw transcript, not to what was learnt from it.
- The hub only accepts requests carrying your token.
- The assistant never sends messages, deletes anything or spends money on its own.

## Status

Phase 1 scaffold. Not yet built: resume-point detection on the Mac, iMessage reading,
background browsing, notifications/nudges, iPhone app.
