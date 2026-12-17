import fs from "node:fs";
import path from "node:path";
import type { Store } from "../db.js";
import type { Llm } from "../agent/llm.js";
import type { GoogleAuth } from "../connectors/google/auth.js";
import { config } from "../config.js";
import type { Job } from "./job.js";
import { BootstrapRunner } from "./runner.js";
import { type MemorySink, sqliteSink, teeSink } from "./sink.js";
import { calendarSweep, contactsSweep, driveSweep, gmailSweep, tasksSweep } from "./sources/google.js";
import { moodleSweep } from "./sources/moodle.js";
import { type MacEnv, realMacEnv } from "./sources/mac/env.js";
import { imessageSweep } from "./sources/mac/imessage.js";
import { notesSweep } from "./sources/mac/notes.js";
import { macContactsSweep } from "./sources/mac/contacts.js";
import { browserSweep } from "./sources/mac/browser.js";
import { filesSweep } from "./sources/mac/files.js";
import { appsSweep } from "./sources/mac/apps.js";
import { screenpipeSweep } from "./sources/mac/screenpipe.js";
import { readBattery } from "./sources/mac/battery.js";
import { deriveJob, modelJob } from "./derive/job.js";

export interface BootstrapDeps {
  store: Store;
  llm: Llm;
  googleAuth: GoogleAuth;
  now: () => Date;
  log: (msg: string) => void;
  /** Extra place for facts, e.g. the life memory. Our own profile tables always get them too. */
  memorySink?: MemorySink;
  macEnv?: MacEnv;
  jobs?: Job[];
}

export function allJobs(d: { googleAuth: GoogleAuth; mac: MacEnv; store: Store }): Job[] {
  return [
    gmailSweep(d.googleAuth, { universityDomains: config.universityDomains, max: config.bootstrapGmailMax }),
    calendarSweep(d.googleAuth),
    driveSweep(d.googleAuth),
    contactsSweep(d.googleAuth),
    tasksSweep(d.googleAuth),
    moodleSweep({ configured: () => Boolean(config.moodleIcalUrl) || fs.existsSync(config.moodleTokenPath) }),
    macContactsSweep(d.mac),
    imessageSweep(d.mac),
    notesSweep(d.mac),
    browserSweep(d.mac),
    filesSweep(d.mac),
    appsSweep(d.mac),
    screenpipeSweep(d.mac),
    deriveJob(() => ({
      timezone: config.timezone,
      universityDomains: config.universityDomains,
      owner: d.store.getState("gmail.owner"),
      googleConnected: d.googleAuth.connected,
    })),
    modelJob(),
  ] as Job[];
}

export function createBootstrap(d: BootstrapDeps) {
  const mac = d.macEnv ?? realMacEnv(path.dirname(path.resolve(config.dbPath)));
  const own = sqliteSink(d.store.db);
  const sink = d.memorySink ? teeSink(own, d.memorySink) : own;
  const jobs = (d.jobs ?? allJobs({ googleAuth: d.googleAuth, mac, store: d.store })) as Job[];
  return new BootstrapRunner({
    store: d.store,
    llm: d.llm,
    sink,
    jobs,
    now: d.now,
    readBattery,
    modelEnabled: config.llmProvider === "ollama",
    modelPerHour: config.bootstrapModelPerHour,
    log: d.log,
  });
}
