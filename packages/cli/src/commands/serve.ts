/*
  `edgestats serve`: the local API + dashboard host. Localhost by default;
  there are no accounts and no cloud because there is no server side to any
  of this. The dashboard is a static build served from packages/web/dist
  when present; the API is the same core surface the MCP server exposes.
*/
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { basename, isAbsolute, join, normalize } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import {
  DslSyntaxError,
  QueryError,
  SESSION_BARS_MAX_CONTEXT,
  buildJournalView,
  checkReportedMultipliers,
  describeRegistry,
  findTrip,
  freshness,
  getSessionBars,
  getSessions,
  getTripBars,
  importJournalFills,
  journalSettingsSchema,
  listAdapters,
  loadJournalSettings,
  parseFillsCsv,
  refreshTradeTagsFromJournal,
  removeJournalSource,
  saveJournalSettings,
  saveTripNote,
  toJournalFills,
  tripNoteSchema,
  readLiveState,
  runPreset,
  runQuery,
  type QueryRequest,
} from "@luxalgo/edge-stats";
import { z } from "zod";
import type { CliContext } from "../context";
import { importBarFiles } from "./bars";
import { packagedDataRoot } from "../context";

/*
  Upload caps. A Profit 1-minute export of about 50,000 bars (a contract's
  liquid months) is about 3.5 MB; 20 MB per file leaves room for a
  continuous series over several years. A request carries files in base64,
  which adds a third: 120 MB holds about 90 MB of files, and the page stops
  a batch at 85 MB. A statement is text (20 million characters); its
  request is capped at 45 MB because JSON escaping can double some
  characters.
*/
const BARS_FILE_MAX_BYTES = 20_000_000;
const BARS_IMPORT_MAX_FILES = 20;
const BARS_IMPORT_MAX_BYTES = 120_000_000;
const JOURNAL_CSV_MAX_CHARS = 20_000_000;
const JOURNAL_IMPORT_MAX_BYTES = 45_000_000;

/** The first problem in a rejected request body, in a sentence (field path first). */
function describeZodError(err: z.ZodError): string {
  const issue = err.issues[0];
  if (!issue) return "invalid request body";
  const path = issue.path.join(".");
  return `invalid request body: ${path ? `${path}: ` : ""}${issue.message}`;
}

const queryBodySchema = z.object({
  dsl: z.string().optional(),
  ast: z.unknown().optional(),
  symbol: z.string(),
  sessionKey: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  groupBy: z.string().optional(),
  sessionsLimit: z.number().int().optional(),
  force: z.boolean().optional(),
});

const presetBodySchema = z.object({
  presetId: z.string(),
  symbol: z.string(),
  params: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
  sessionKey: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  groupBy: z.string().optional(),
  sessionsLimit: z.number().int().optional(),
  force: z.boolean().optional(),
});

const journalQuerySchema = z.object({
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  symbol: z.string().optional(),
  setup: z.string().optional(),
  direction: z.enum(["long", "short"]).optional(),
  tag: z.string().optional(),
  by: z.enum(["setup", "symbol", "direction", "weekday", "hour", "tag"]).optional(),
});

const journalImportSchema = z.object({
  csv: z.string().min(1).max(JOURNAL_CSV_MAX_CHARS),
  filename: z.string().max(200).default("upload.csv"),
  map: z.record(z.string(), z.string()).optional(),
  decimal: z.enum([",", "."]).optional(),
  timeZone: z.string().optional(),
  monthFirst: z.boolean().optional(),
});

const tripBarsQuerySchema = z
  .object({
    tf: z
      .string()
      .regex(/^([1-9]\d{0,2})m$/, "tf wants minutes, e.g. 1m, 5m, 15m, 60m")
      .optional(),
    window: z.enum(["trade", "day", "week"]).optional(),
  })
  .strict();

const barsImportSchema = z.object({
  files: z
    .array(
      z.object({
        name: z.string().max(200),
        base64: z
          .string()
          .min(1)
          .max(Math.ceil((BARS_FILE_MAX_BYTES * 4) / 3) + 4),
      }),
    )
    .min(1)
    .max(BARS_IMPORT_MAX_FILES),
});

const journalRemoveSchema = z.object({ source: z.string().min(1).max(500) });

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const sessionBarsQuerySchema = z.object({
  context: z.coerce.number().int().min(0).max(SESSION_BARS_MAX_CONTEXT).optional(),
});

/** An Origin header as a URL, or null when it is not one ("null", garbage). */
function originUrl(origin: string): URL | null {
  try {
    return new URL(origin);
  } catch {
    return null;
  }
}

/** Wildcard bind addresses: the user chose to serve beyond this machine. */
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]"]);

/**
 * The address a request came from, when it came over a socket (a request
 * built in-process, as tests do, has none).
 */
function remoteAddress(c: Context): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? null;
}

/** 127.0.0.0/8 or ::1, also written as an IPv4-mapped IPv6 address. */
function isLoopback(address: string): boolean {
  const a = address.replace(/^::ffff:/i, "");
  return a === "::1" || (isIP(a) === 4 && a.startsWith("127."));
}

/** An IP address written as such (a DNS-rebinding page can only use a name). */
function isLiteralIp(host: string): boolean {
  return isIP(host.replace(/^\[|\]$/g, "")) !== 0;
}

/**
 * A failure's message for the browser. Node's own file and network errors
 * (they carry a `code` like ENOENT and often a path on this machine) become
 * a sentence pointing at the terminal, where the full error is printed; the
 * engine's own messages, which say what was wrong with the input, pass.
 */
export function publicMessage(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (!(err instanceof Error) || (typeof code === "string" && /^E[A-Z]+$/.test(code))) {
    console.error(err);
    return "the server could not read or write a file; the details are in the terminal running edgestats serve";
  }
  return err.message;
}

/**
 * The API for one `serve`. `bindHost` is the address the server listens on
 * (the --host flag or serve.host); it decides who may read.
 */
export function buildApp(ctx: CliContext, bindHost: string = ctx.config.serve.host): Hono {
  const app = new Hono();
  const allowedHosts = new Set([...LOCAL_HOSTS, bindHost]);
  const servesBeyondLocalhost = WILDCARD_HOSTS.has(bindHost);

  /*
    The API holds your trades and writes files in your data directory, and
    any website you visit can send requests to 127.0.0.1. So:
    - a request must be addressed to a local host name or the bind address
      (a DNS-rebinding page addresses its own name); when the bind address
      is a wildcard (you chose to serve your network) reads also answer on
      any IP address, never on a name;
    - a page may only read responses or write from its own origin, which
      must be on a localhost name: same host name and same port as the
      request (the dashboard served here, or the Vite dev server that
      proxies to it). Another program on another localhost port is turned
      away, and http://localhost.example.com is not localhost;
    - every write (any method but GET/HEAD/OPTIONS) takes only JSON, which
      makes a browser send a CORS preflight that other origins fail, and
      only from this computer: the connection's own address must be a
      loopback one. Headers (Host, Origin) are the sender's to write, so
      when you serve your network a program on another machine could
      claim to be localhost; the socket address it cannot fake.
  */
  const sameLocalOrigin = (origin: string, requestUrl: string): boolean => {
    const o = originUrl(origin);
    if (o === null || !LOCAL_HOSTS.has(o.hostname)) return false;
    const req = new URL(requestUrl);
    return o.host === req.host;
  };
  app.use("/api/*", async (c, next) => {
    const host = new URL(c.req.url).hostname;
    const write = c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS";
    const known = allowedHosts.has(host);
    if (!known && (write || !servesBeyondLocalhost || !isLiteralIp(host))) {
      return c.json({ error: "the API only answers on a local host name" }, 403);
    }
    if (write) {
      const from = remoteAddress(c);
      if (from !== null && !isLoopback(from)) {
        return c.json(
          {
            error:
              "API writes are only accepted from this computer: open the dashboard at http://localhost to import or edit",
          },
          403,
        );
      }
      const type = c.req.header("content-type") ?? "";
      if (!type.toLowerCase().startsWith("application/json")) {
        return c.json({ error: "API writes take application/json" }, 415);
      }
      const origin = c.req.header("origin");
      if (origin !== undefined && !sameLocalOrigin(origin, c.req.url)) {
        return c.json(
          {
            error:
              "API writes are only accepted from the dashboard served here, opened at a localhost address",
          },
          403,
        );
      }
    }
    await next();
  });
  app.use(
    "/api/*",
    cors({
      origin: (origin, c) => (sameLocalOrigin(origin, c.req.url) ? origin : undefined),
    }),
  );

  // Request bodies are capped before they are read: the uploads at what
  // their schemas allow, everything else at 1 MB.
  const limit = (maxSize: number) =>
    bodyLimit({
      maxSize,
      onError: (c) =>
        c.json({ error: `request too large (over ${Math.round(maxSize / 1_000_000)} MB)` }, 413),
    });
  app.use("/api/bars/import", limit(BARS_IMPORT_MAX_BYTES));
  app.use("/api/journal/import", limit(JOURNAL_IMPORT_MAX_BYTES));
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/bars/import" || c.req.path === "/api/journal/import") return next();
    return limit(1_000_000)(c, next);
  });

  app.onError((err, c) => {
    if (err instanceof QueryError) {
      return c.json({ error: err.message, hint: err.hint ?? null }, 400);
    }
    if (err instanceof DslSyntaxError) {
      return c.json(
        { error: err.message, hint: err.hint ?? null, position: err.pos, length: err.len },
        400,
      );
    }
    if (err instanceof z.ZodError) {
      return c.json({ error: describeZodError(err), issues: err.issues }, 400);
    }
    // Unexpected: the full error (paths included) stays in this terminal.
    console.error(err);
    return c.json(
      {
        error:
          "unexpected error on the server; the details are in the terminal running edgestats serve",
      },
      500,
    );
  });

  app.get("/api/health", async (c) =>
    c.json({ ok: true, fingerprint: await ctx.store.fingerprint() }),
  );
  app.get("/api/registry", (c) => {
    const kind = c.req.query("kind") as "field" | "predicate" | "outcome" | undefined;
    return c.json({ entries: describeRegistry(kind) });
  });
  app.get("/api/adapters", (c) =>
    c.json({
      adapters: listAdapters().map((a) => ({
        id: a.id,
        title: a.title,
        doc: a.doc,
        requiresEnv: a.requiresEnv,
      })),
    }),
  );
  app.get("/api/symbols", (c) => c.json({ symbols: ctx.config.symbols }));
  app.get("/api/presets", (c) => c.json({ presets: ctx.presets }));
  app.get("/api/freshness", async (c) => c.json(await freshness(ctx.store, ctx.config)));

  app.post("/api/query", async (c) => {
    const body = queryBodySchema.parse(await c.req.json());
    return c.json(await runQuery(ctx.store, ctx.config, body as QueryRequest));
  });
  app.post("/api/preset", async (c) => {
    const body = presetBodySchema.parse(await c.req.json());
    return c.json(await runPreset(ctx.store, ctx.config, ctx.presets, body));
  });
  app.post("/api/sessions", async (c) => {
    const body = z.object({ ids: z.array(z.string()).max(500) }).parse(await c.req.json());
    return c.json({ sessions: await getSessions(ctx.store, body.ids) });
  });

  // Session view: one session's bars at the store's base timeframe plus the
  // levels the engine derived for it. Reads only the session's own
  // (symbol, tf, year) partition, so history size never enters the cost.
  app.get("/api/sessions/:sessionId/bars", async (c) => {
    const { context } = sessionBarsQuerySchema.parse({ context: c.req.query("context") });
    return c.json(
      await getSessionBars(ctx.store, ctx.config, c.req.param("sessionId"), {
        contextBars: context,
      }),
    );
  });

  // Live Board state: the board writes the 'live_state' meta seam every
  // evaluation pass; absent or unparseable reads as { enabled: false }.
  app.get("/api/live/state", async (c) => c.json(await readLiveState(ctx.store)));

  // Trade journal: round trips rebuilt from <dataDir>/journal on every read.
  app.get("/api/journal", async (c) => {
    const q = journalQuerySchema.parse(c.req.query());
    const { by, ...filter } = q;
    const opts = Object.fromEntries(
      Object.entries({ ...filter, groupBy: by }).filter(([, v]) => v !== undefined && v !== ""),
    );
    return c.json(await buildJournalView(ctx.dataDir, ctx.config, ctx.store, opts));
  });
  app.get("/api/journal/trips/:id/bars", async (c) => {
    const q = tripBarsQuerySchema.parse(c.req.query());
    const result = await getTripBars(ctx.dataDir, ctx.config, ctx.store, c.req.param("id"), q);
    if (result === null) return c.json({ error: "no trade with this id" }, 404);
    return c.json(result);
  });
  app.put("/api/journal/trips/:id/note", async (c) => {
    const note = tripNoteSchema.parse(await c.req.json());
    const id = c.req.param("id");
    if ((await findTrip(ctx.dataDir, ctx.config, null, id)) === null)
      return c.json({ error: "no trade with this id" }, 404);
    return c.json({ note: saveTripNote(ctx.dataDir, id, note) });
  });
  app.put("/api/journal/settings", async (c) => {
    const patch = journalSettingsSchema.partial().parse(await c.req.json());
    try {
      return c.json({ settings: saveJournalSettings(ctx.dataDir, patch) });
    } catch (err) {
      if (err instanceof z.ZodError) throw err;
      return c.json({ error: publicMessage(err) }, 400);
    }
  });
  app.post("/api/journal/import", async (c) => {
    const body = journalImportSchema.parse(await c.req.json());
    const settings = loadJournalSettings(ctx.dataDir);
    let parsed: ReturnType<typeof parseFillsCsv>;
    try {
      parsed = parseFillsCsv(body.csv, {
        timeZone: body.timeZone ?? settings.timeZone,
        dayFirst: body.monthFirst !== true,
        ...(body.decimal !== undefined ? { decimal: body.decimal } : {}),
      });
    } catch (err) {
      return c.json({ error: publicMessage(err) }, 400);
    }
    const source = `${body.filename.replace(/[^\w.\- ]/g, "_")} (${parsed.contentHash})`;
    const fills = toJournalFills(parsed.fills, {
      source,
      storeSymbols: ctx.config.symbols.map((s) => s.symbol),
      map: body.map ?? {},
    });
    const multipliers = checkReportedMultipliers(
      ctx.dataDir,
      parsed.reported,
      ctx.config.symbols.map((s) => s.symbol),
      body.map ?? {},
    );
    const result = importJournalFills(ctx.dataDir, fills, { layout: parsed.layout });
    const taggedDays =
      fills.length > 0 ? await refreshTradeTagsFromJournal(ctx.store, ctx.config) : null;
    return c.json({
      ...result,
      layout: parsed.layout,
      columns: parsed.columns,
      skipped: parsed.skipped,
      multipliers,
      taggedDays,
      source,
    });
  });
  app.post("/api/journal/remove", async (c) => {
    const { source } = journalRemoveSchema.parse(await c.req.json());
    let result: ReturnType<typeof removeJournalSource>;
    try {
      result = removeJournalSource(ctx.dataDir, source);
    } catch (err) {
      return c.json({ error: publicMessage(err) }, 400);
    }
    await refreshTradeTagsFromJournal(ctx.store, ctx.config);
    return c.json(result);
  });

  app.post("/api/bars/import", async (c) => {
    const body = barsImportSchema.parse(await c.req.json());
    const imported = await importBarFiles(
      ctx,
      body.files.map((f) => ({ name: f.name, bytes: Buffer.from(f.base64, "base64") })),
    );
    // A file saved outside the data directory (a symbol's own export
    // folder) is named, not located: the browser has no use for the path.
    const result = {
      ...imported,
      files: imported.files.map((f) =>
        isAbsolute(f.savedAs) ? { ...f, savedAs: basename(f.savedAs) } : f,
      ),
      errors: imported.errors.map((e) => ({
        name: e.name,
        error: e.cause !== undefined ? publicMessage(e.cause) : e.error,
      })),
      symbols: imported.symbols.map(({ syncCause, syncError, ...s }) =>
        syncError === undefined
          ? s
          : { ...s, syncError: syncCause !== undefined ? publicMessage(syncCause) : syncError },
      ),
    };
    if (result.files.length === 0) {
      // Nothing usable: the reasons travel as the error too, so a client that
      // only reads `error` still says what was wrong with the file.
      const first = result.errors[0];
      return c.json(
        {
          ...result,
          error: first ? `${first.name}: ${first.error}` : "no bars imported",
        },
        400,
      );
    }
    return c.json(result);
  });

  // Static dashboard build, when present.
  const webDist = join(packagedDataRoot(), "packages", "web", "dist");
  if (existsSync(join(webDist, "index.html"))) {
    const indexHtml = readFileSync(join(webDist, "index.html"), "utf8");
    const MIME: Record<string, string> = {
      ".js": "text/javascript",
      ".css": "text/css",
      ".svg": "image/svg+xml",
      ".woff2": "font/woff2",
      ".txt": "text/plain; charset=utf-8",
    };
    const serveFromDist = (c: Context) => {
      const path = normalize(join(webDist, c.req.path));
      if (!path.startsWith(webDist) || !existsSync(path)) return c.notFound();
      const ext = path.slice(path.lastIndexOf("."));
      const body = readFileSync(path);
      return c.body(body, 200, {
        "content-type": MIME[ext] ?? "application/octet-stream",
        "cache-control": "public, max-age=3600",
      });
    };
    app.get("/assets/*", serveFromDist);
    app.get("/fonts/*", serveFromDist);
    app.get("*", (c) => c.html(indexHtml));
  } else {
    app.get("/", (c) =>
      c.html(
        `<!doctype html><meta charset="utf-8"><title>Edge Stats</title>
         <body style="font-family: system-ui; background:#0b0e14; color:#e6e6e6; padding:4rem">
         <h1>Edge Stats</h1>
         <p>The API is up. The dashboard is not built yet. Run
         <code>pnpm --filter @luxalgo/edge-stats-web build</code> and restart, or use the CLI:</p>
         <pre>edgestats query "gapFill WHERE dayOfWeek = Tue" --symbol DEMO_STK</pre>
         <p>API: <a style="color:#7aa2ff" href="/api/health">/api/health</a> ·
         <a style="color:#7aa2ff" href="/api/registry">/api/registry</a> ·
         <a style="color:#7aa2ff" href="/api/presets">/api/presets</a></p></body>`,
      ),
    );
  }
  return app;
}

export function startServer(ctx: CliContext, port: number, host: string): void {
  const app = buildApp(ctx, host);
  serve({ fetch: app.fetch, port, hostname: host }, (info) => {
    console.log(`edge-stats serving on http://${host}:${info.port}`);
    console.log(`  dashboard  http://${host}:${info.port}/`);
    console.log(`  api        http://${host}:${info.port}/api/health`);
  });
}
