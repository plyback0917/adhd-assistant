/**
 * MCP server: lets other AI apps (Claude Desktop, Claude Code, Cursor, ...) use Scott's life
 * memory. It is a thin client of the hub over HTTP, so the hub stays the only writer, keeps its
 * privacy rules, and runs the one local model queue. Uses MEMORY_TOKEN, which can only reach
 * /memory and /commitments.
 *
 *   HUB_URL=http://127.0.0.1:8787 MEMORY_TOKEN=... npx tsx src/mcp/server.ts
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

interface Opts {
  hubUrl: string;
  token: string;
  allowForget: boolean;
  fetchImpl?: typeof fetch;
}

type Text = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

export function buildMcpServer(o: Opts): McpServer {
  const f = o.fetchImpl ?? fetch;
  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    let res: Response;
    try {
      res = await f(new URL(path, o.hubUrl), {
        method,
        headers: { Authorization: `Bearer ${o.token}`, "x-memory-origin": "mcp", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new Error("The assistant hub is not running on this Mac (start it, then try again).");
    }
    if (!res.ok) throw new Error(`Hub ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  };
  const ok = (text: string): Text => ({ content: [{ type: "text", text }] });
  const fail = (err: unknown): Text => ({ content: [{ type: "text", text: (err as Error).message }], isError: true });
  const qs = (p: Record<string, string | number | undefined>) =>
    Object.entries(p)
      .filter(([, v]) => v !== undefined && v !== "")
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join("&");

  type R = { id: string; at: string; title: string; snippet: string; place: string | null };
  const fmt = (rs: R[]) =>
    rs.length ? rs.map((r) => `[${r.id}] ${r.at}${r.place ? ` @ ${r.place}` : ""}: ${r.title}\n  ${r.snippet}`).join("\n") : "Nothing found in memory.";

  const server = new McpServer({ name: "scott-life-memory", version: "0.1.0" });
  const ro = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    "search_memory",
    {
      description:
        "Search the user's private life memory (what they did, said, read, who they met, where they were, what they promised). Returns matching memories with ids (E=episode, F=fact, C=commitment) and times. Phrases like 'yesterday' or 'last week' in the query narrow the time range.",
      inputSchema: {
        query: z.string().min(1),
        from: z.string().optional().describe("ISO date-time"),
        to: z.string().optional().describe("ISO date-time"),
        kinds: z.array(z.enum(["episode", "fact", "commitment"])).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: ro,
    },
    async ({ query, from, to, kinds, limit }) => {
      try {
        const r = (await call("GET", `/memory/search?${qs({ q: query, from, to, kinds: kinds?.join(","), limit })}`)) as { mode: string; results: R[] };
        return ok(`${fmt(r.results)}\n\n(search: ${r.mode})`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "recall",
    {
      description:
        "Answer a question about the user's own past from their memory, e.g. 'what did I say about the essay?', 'where did I leave off on the lab report?', 'who did I meet on Tuesday?'. Returns a short answer with the memories it used.",
      inputSchema: { question: z.string().min(1) },
      annotations: ro,
    },
    async ({ question }) => {
      try {
        const r = (await call("POST", "/memory/recall", { q: question })) as { answer: string | null; citations: R[]; results: R[] };
        const used = r.citations.length ? r.citations : r.results.slice(0, 5);
        return ok(`${r.answer ?? "(no written answer; matching memories below)"}\n\nMemories:\n${fmt(used)}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_day",
    {
      description: "Everything remembered about one day: episodes (memory bubbles), people, places and commitments.",
      inputSchema: { date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD, default today") },
      annotations: ro,
    },
    async ({ date }) => {
      try {
        const d = (await call("GET", `/memory/day?${qs({ date })}`)) as {
          date: string;
          episodes: Array<{ id: number; started_at: string; title: string; summary: string; place: string | null; people: string[] }>;
          commitments: Array<{ id: number; text: string; status: string }>;
          people: string[];
          places: string[];
        };
        const lines = [
          `# ${d.date}`,
          ...d.episodes.map((e) => `[E${e.id}] ${e.started_at} ${e.title}${e.place ? ` @ ${e.place}` : ""}: ${e.summary}${e.people.length ? ` (with ${e.people.join(", ")})` : ""}`),
          d.commitments.length ? `\nCommitments:\n${d.commitments.map((c) => `[C${c.id}] (${c.status}) ${c.text}`).join("\n")}` : "",
          d.people.length ? `\nPeople: ${d.people.join(", ")}` : "",
          d.places.length ? `Places: ${d.places.join(", ")}` : "",
        ];
        return ok(lines.filter(Boolean).join("\n") || "Nothing remembered for that day.");
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_commitments",
    {
      description: "Things the user said they would do (promised) or was asked to do (asked), with due dates and status.",
      inputSchema: { status: z.enum(["open", "done", "dropped", "all"]).optional(), from: z.string().optional(), to: z.string().optional() },
      annotations: ro,
    },
    async ({ status, from, to }) => {
      try {
        const cs = (await call("GET", `/commitments?${qs({ status: status ?? "open", from, to })}`)) as Array<{
          id: number;
          text: string;
          direction: string;
          who: string | null;
          due_at: string | null;
          status: string;
        }>;
        return ok(
          cs.length
            ? cs.map((c) => `[C${c.id}] (${c.status}, ${c.direction}) ${c.text}${c.who ? ` [${c.who}]` : ""}${c.due_at ? ` due ${c.due_at}` : ""}`).join("\n")
            : "No commitments.",
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_profile",
    {
      description: "A compact summary of the user to personalise answers: who they are, recent days, people, and open commitments.",
      inputSchema: { max_chars: z.number().int().min(500).max(20000).optional() },
      annotations: ro,
    },
    async ({ max_chars }) => {
      try {
        const r = (await call("GET", `/memory/context?${qs({ max_chars })}`)) as { context: string };
        return ok(r.context);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "add_memory",
    {
      description: "Save something to the user's memory when they ask you to remember it.",
      inputSchema: {
        text: z.string().min(1).max(4000),
        at: z.string().optional().describe("ISO date-time it happened, default now"),
        people: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const r = (await call("POST", "/memory", args)) as { id: string };
        return ok(`Saved as ${r.id}.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  if (o.allowForget) {
    server.registerTool(
      "forget",
      {
        description: "Permanently delete memories by id (E12, F40) or a whole day (YYYY-MM-DD). Only when the user explicitly asks.",
        inputSchema: { ids: z.array(z.string()).optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      async ({ ids, date }) => {
        try {
          const done: string[] = [];
          for (const id of ids ?? []) {
            const kind = id.trim().toUpperCase()[0];
            if (kind === "E") await call("DELETE", `/memory/episodes/${encodeURIComponent(id)}`);
            else if (kind === "F") await call("DELETE", `/memory/facts/${encodeURIComponent(id)}`);
            else continue;
            done.push(id);
          }
          if (date) {
            await call("DELETE", `/memory?date=${date}`);
            done.push(date);
          }
          return ok(done.length ? `Forgot ${done.join(", ")}.` : "Nothing to forget.");
        } catch (e) {
          return fail(e);
        }
      },
    );
  }
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = buildMcpServer({
    hubUrl: process.env.HUB_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8787}`,
    token: process.env.MEMORY_TOKEN ?? process.env.HUB_TOKEN ?? "",
    allowForget: process.env.MEMORY_MCP_ALLOW_FORGET === "1",
  });
  await server.connect(new StdioServerTransport());
  console.error("Life memory MCP server running on stdio");
}
