import path from "node:path";
import { type Job, Unavailable } from "../../job.js";
import { normPhone } from "../google.js";
import { type MacEnv, isPermission, openCopy, requireMac } from "./env.js";
import { FDA_NOTE } from "./env.js";

/**
 * The Mac's Contacts (which include iCloud contacts): names for phone numbers and emails, so a
 * Messages handle like +447700900123 and a Gmail address become one person.
 */
export function macContactsSweep(env: MacEnv): Job<{ done?: number }> {
  return {
    id: "contacts",
    label: "Contacts on this Mac",
    kind: "source",
    async step(ctx) {
      requireMac(env);
      const base = path.join(env.home, "Library/Application Support/AddressBook");
      let files: string[] = [];
      try {
        const sources = path.join(base, "Sources");
        files = env.exists(sources) ? env.readdir(sources).map((s) => path.join(sources, s, "AddressBook-v22.abcddb")) : [];
        files.push(path.join(base, "AddressBook-v22.abcddb"));
      } catch (err) {
        if (isPermission(err)) throw new Unavailable(FDA_NOTE);
        throw err;
      }
      files = files.filter((f) => env.exists(f));
      if (!files.length) {
        try {
          env.readdir(base);
        } catch (err) {
          if (isPermission(err)) throw new Unavailable(FDA_NOTE);
        }
        throw new Unavailable("No contacts on this Mac");
      }
      let n = 0;
      for (const f of files) {
        const { db, close } = openCopy(env, f);
        try {
          const people = db
            .prepare(`SELECT Z_PK id, ZFIRSTNAME first, ZLASTNAME last, ZORGANIZATION org, ZNICKNAME nick FROM ZABCDRECORD
                      WHERE ZFIRSTNAME IS NOT NULL OR ZLASTNAME IS NOT NULL OR ZORGANIZATION IS NOT NULL`)
            .all() as Array<{ id: number; first: string | null; last: string | null; org: string | null; nick: string | null }>;
          const phones = db.prepare(`SELECT ZOWNER owner, ZFULLNUMBER v FROM ZABCDPHONENUMBER`).all() as Array<{ owner: number; v: string }>;
          const emails = db.prepare(`SELECT ZOWNER owner, ZADDRESS v FROM ZABCDEMAILADDRESS`).all() as Array<{ owner: number; v: string }>;
          const byOwner = (rows: Array<{ owner: number; v: string }>) => {
            const m = new Map<number, string[]>();
            for (const r of rows) if (r.v) m.set(r.owner, [...(m.get(r.owner) ?? []), r.v]);
            return m;
          };
          const ph = byOwner(phones);
          const em = byOwner(emails);
          ctx.stage(
            people.map((p) => {
              const name = [p.first, p.last].filter(Boolean).join(" ") || p.org || "";
              const mails = (em.get(p.id) ?? []).map((e) => e.toLowerCase());
              return {
                source: "contacts",
                kind: "contact",
                ref: `${path.basename(path.dirname(f))}:${p.id}`,
                at: ctx.now().toISOString(),
                who: mails[0] ?? null,
                title: name,
                meta: { saved: true, emails: mails, phones: (ph.get(p.id) ?? []).map(normPhone).filter(Boolean), org: p.org, nick: p.nick },
              };
            }),
          );
          n += people.length;
        } catch (err) {
          if (/no such table/i.test(String((err as Error).message))) continue;
          throw err;
        } finally {
          close();
        }
      }
      return { cursor: {}, done: n, total: n, finished: true };
    },
  };
}
