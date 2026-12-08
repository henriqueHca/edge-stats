/*
  The `edgestats serve` API over the demo store's synthetic data: the same
  seeded generator `edgestats init --demo` runs, on a shorter date range so
  the test stays quick. Asserts the session-view endpoint returns one
  session's 1m bars from its partition with the derived levels attached,
  and that it bounds what it will serve.
*/
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import {
  Store,
  configSchema,
  loadPresets,
  syncSymbols,
  type EdgeStatsConfig,
  type JournalView,
  type QueryResult,
  type TripBarsResult,
  type SessionBarsResult,
} from "@luxalgo/edge-stats";
import { buildApp, publicMessage } from "../src/commands/serve";
import type { CliContext } from "../src/context";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

let dataDir: string;
let store: Store;
let app: Hono;
let appCtx: CliContext;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "edge-stats-serve-"));
  mkdirSync(join(dataDir, "calendar"), { recursive: true });
  mkdirSync(join(dataDir, "events"), { recursive: true });
  copyFileSync(
    join(repoRoot, "data", "holidays", "nyse.json"),
    join(dataDir, "calendar", "nyse.json"),
  );
  copyFileSync(
    join(repoRoot, "data", "holidays", "cme.json"),
    join(dataDir, "calendar", "cme.json"),
  );
  cpSync(join(repoRoot, "presets"), join(dataDir, "presets"), { recursive: true });

  // The demo symbols with the demo seeds, over one quarter instead of two years.
  const config: EdgeStatsConfig = configSchema.parse({
    dataDir,
    symbols: [
      {
        symbol: "DEMO_STK",
        adapter: "synthetic",
        assetClass: "equity",
        tf: "1m",
        adapterOptions: { profile: "equity", seed: 42, from: "2024-01-02", to: "2024-03-28" },
      },
      {
        symbol: "DEMO_FUT",
        adapter: "synthetic",
        assetClass: "future",
        tf: "1m",
        adapterOptions: { profile: "future", seed: 1337, from: "2024-01-02", to: "2024-03-28" },
      },
    ],
  });
  store = await Store.open(dataDir);
  await syncSymbols(store, config, { untilMs: Date.UTC(2024, 3, 1) });
  const ctx: CliContext = {
    config,
    configPath: join(dataDir, "edge-stats.config.json"),
    rootDir: dataDir,
    dataDir,
    store,
    presets: loadPresets(join(dataDir, "presets")),
  };
  app = buildApp(ctx);
  appCtx = ctx;
}, 120_000);

afterAll(async () => {
  await store.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function getJson<T>(path: string): Promise<{ status: number; body: T }> {
  const res = await app.request(path);
  return { status: res.status, body: (await res.json()) as T };
}

async function postJson<T>(path: string, payload: unknown): Promise<{ status: number; body: T }> {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: (await res.json()) as T };
}

describe("GET /api/sessions/:sessionId/bars", () => {
  it("returns one RTH session's 1m bars with the gap levels the report used", async () => {
    const run = await postJson<QueryResult>("/api/query", {
      dsl: "gapFill WHERE gapDir = down",
      symbol: "DEMO_STK",
      sessionsLimit: 5,
    });
    expect(run.status).toBe(200);
    expect(run.body.sessions.length).toBeGreaterThan(0);
    const ref = run.body.sessions[0]!;

    const { status, body } = await getJson<SessionBarsResult>(
      `/api/sessions/${encodeURIComponent(ref.sessionId)}/bars`,
    );
    expect(status).toBe(200);
    expect(body.sessionId).toBe(ref.sessionId);
    expect(body.tradeDate).toBe(ref.tradeDate);
    expect(body).toMatchObject({ symbol: "DEMO_STK", sessionKey: "rth", tf: "1m" });
    expect(body.tz).toBe("America/New_York");

    // A full NYSE RTH day at 1m is 390 bars, strictly inside [start, end), ascending.
    expect(body.bars).toHaveLength(390);
    expect(body.bars[0]?.ts).toBe(body.startTs);
    expect(body.bars.at(-1)!.ts).toBe(body.endTs - 60_000);
    for (let i = 1; i < body.bars.length; i += 1) {
      expect(body.bars[i]!.ts - body.bars[i - 1]!.ts).toBe(60_000);
    }

    // The levels are the ones the query conditioned on; the fill is verifiable in the bars.
    expect(body.levels.gapDir).toBe("down");
    expect(body.levels.prevClose).not.toBeNull();
    expect(body.levels.open).toBe(body.bars[0]?.open);
    expect(body.levels.open!).toBeLessThan(body.levels.prevClose!);
    if (ref.success) {
      expect(body.levels.gapFilled).toBe(true);
      expect(body.times.gapFillMin).toBe(ref.value);
      const fillBar = body.bars[body.times.gapFillMin!];
      expect(fillBar?.high).toBeGreaterThanOrEqual(body.levels.prevClose!);
    } else {
      expect(body.levels.gapFilled).toBe(false);
      expect(body.bars.every((b) => b.high < body.levels.prevClose!)).toBe(true);
    }
    expect(body.levels.openingRanges.map((o) => o.window)).toEqual([5, 10, 15, 30, 60]);
    expect(body.levels.ibWindow).toBe(60);

    // Default context: 30 bars from the prior RTH session (the demo equity has no pre-market).
    expect(body.context.kind).toBe("prior-session");
    expect(body.context.bars).toHaveLength(30);
    expect(body.context.bars.every((b) => b.ts < body.startTs)).toBe(true);
    expect(body.disclaimer).toContain("Not predictions");
  });

  it("marks contiguous pre-session bars as such on a 24h futures store", async () => {
    const run = await postJson<QueryResult>("/api/query", {
      dsl: "gapFill",
      symbol: "DEMO_FUT",
      sessionKey: "rth",
      sessionsLimit: 1,
    });
    const ref = run.body.sessions[0]!;
    const { body } = await getJson<SessionBarsResult>(
      `/api/sessions/${encodeURIComponent(ref.sessionId)}/bars?context=15`,
    );
    // Globex trades right up to the RTH open, so the context is pre-session, not a prior day.
    expect(body.context.kind).toBe("pre-session");
    expect(body.context.bars).toHaveLength(15);
    expect(body.startTs - body.context.bars.at(-1)!.ts).toBe(60_000);
    expect(body.bars.length).toBeGreaterThan(0);
  });

  it("bounds the request: unknown sessions and oversized context are refused", async () => {
    const missing = await getJson<{ error: string; hint: string | null }>(
      `/api/sessions/${encodeURIComponent("DEMO_STK|rth|1999-01-01")}/bars`,
    );
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/unknown session/);
    expect(missing.body.hint).toContain("sessions[].sessionId");

    const run = await postJson<QueryResult>("/api/query", {
      dsl: "closeGreen",
      symbol: "DEMO_STK",
      sessionsLimit: 1,
    });
    const id = encodeURIComponent(run.body.sessions[0]!.sessionId);
    const tooMuch = await getJson<{ error: string }>(`/api/sessions/${id}/bars?context=1000`);
    expect(tooMuch.status).toBe(400);
    const nonsense = await getJson<{ error: string }>(`/api/sessions/${id}/bars?context=abc`);
    expect(nonsense.status).toBe(400);
    const none = await getJson<SessionBarsResult>(`/api/sessions/${id}/bars?context=0`);
    expect(none.status).toBe(200);
    expect(none.body.context).toMatchObject({ kind: "none", bars: [] });
  });
});

describe("trade journal API", () => {
  async function send(
    method: string,
    path: string,
    payload: unknown,
    headers: Record<string, string> = { "content-type": "application/json" },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await app.request(path, { method, headers, body: JSON.stringify(payload) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it("imports a statement, prices the trade and measures its excursion from the bars", async () => {
    // Two real DEMO_FUT bars 30 minutes apart inside the 2024-01-10 RTH session.
    const rows = await store.all(`
      SELECT ts, low, high, close FROM bars
      WHERE symbol = 'DEMO_FUT' AND ts >= ${Date.parse("2024-01-10T15:00:00Z")}
        AND ts <= ${Date.parse("2024-01-10T15:30:00Z")}
      ORDER BY ts
    `);
    expect(rows).toHaveLength(31);
    const entry = rows[0]!;
    const exit = rows[30]!;
    const iso = (ms: unknown) => new Date(Number(ms) + 30_000).toISOString();
    const csv = [
      "symbol,side,quantity,price,executed at,commission",
      `DEMO_FUT,buy,2,${Number(entry.close)},${iso(entry.ts)},1`,
      `DEMO_FUT,sell,2,${Number(exit.close)},${iso(exit.ts)},1`,
    ].join("\n");

    const imported = await send("POST", "/api/journal/import", { csv, filename: "test.csv" });
    expect(imported.status).toBe(200);
    expect(imported.body).toMatchObject({
      added: 2,
      duplicates: 0,
      layout: "fills",
      taggedDays: 1,
    });

    const settings = await send("PUT", "/api/journal/settings", {
      contracts: { DEMO_FUT: { multiplier: 50 } },
    });
    expect(settings.status).toBe(200);

    const { status, body } = await getJson<JournalView>("/api/journal");
    expect(status).toBe(200);
    expect(body.trips).toHaveLength(1);
    const trip = body.trips[0]!;
    const points = Number(exit.close) - Number(entry.close);
    expect(trip).toMatchObject({ symbol: "DEMO_FUT", direction: "long", tradeDate: "2024-01-10" });
    expect(trip.points).toBeCloseTo(points);
    expect(trip.netPnl).toBeCloseTo(points * 2 * 50 - 2);
    // Every bar overlapping the holding period: the entry bar through the exit bar.
    const lo = Math.min(...rows.map((r) => Number(r.low)));
    const hi = Math.max(...rows.map((r) => Number(r.high)));
    expect(trip.mfe).toBeCloseTo(hi - Number(entry.close));
    expect(trip.mae).toBeCloseTo(Number(entry.close) - lo);
    expect(body.summary.trades).toBe(1);

    const bars = await getJson<TripBarsResult>(`/api/journal/trips/${trip.id}/bars`);
    expect(bars.status).toBe(200);
    // 40 bars (40 minutes) before a fill at hh:mm:30, widened to whole bars → 40 bars before the entry bar.
    expect(bars.body.bars[0]!.ts).toBe(Number(entry.ts) - 40 * 60_000);
    expect(bars.body).toMatchObject({ tf: "1m", source: "stored", window: "trade" });
    expect(bars.body.bars.length).toBeGreaterThan(80);

    const noted = await send("PUT", `/api/journal/trips/${trip.id}/note`, {
      setup: "Rompimento",
      tags: ["Seguiu o plano"],
      rating: 4,
    });
    expect(noted.status).toBe(200);
    const grouped = await getJson<JournalView>("/api/journal?by=setup&setup=Rompimento");
    expect(grouped.body.trips).toHaveLength(1);
    expect(grouped.body.groups.map((g) => g.key)).toEqual(["Rompimento"]);
    expect(grouped.body.trips[0]!.note).toMatchObject({ setup: "Rompimento", rating: 4 });
  });

  it("refuses bad notes, unknown trades and unparseable statements", async () => {
    const view = await getJson<JournalView>("/api/journal");
    const id = view.body.trips[0]!.id;
    expect((await send("PUT", `/api/journal/trips/${id}/note`, { rating: 9 })).status).toBe(400);
    expect((await send("PUT", `/api/journal/trips/${id}/note`, { evil: 1 })).status).toBe(400);
    expect((await send("PUT", "/api/journal/trips/nope/note", { setup: "x" })).status).toBe(404);
    expect((await getJson("/api/journal/trips/nope/bars")).status).toBe(404);
    const bad = await send("POST", "/api/journal/import", { csv: "a,b\n1,2" });
    expect(bad.status).toBe(400);
    expect(String(bad.body.error)).toMatch(/no header found/);
    expect((await send("PUT", "/api/journal/settings", { timeZone: "Nope/Nope" })).status).toBe(
      400,
    );
  });

  it("only takes journal writes as JSON from a local page on a local host name", async () => {
    const note = { setup: "x" };
    const asText = await send("PUT", "/api/journal/settings", note, {
      "content-type": "text/plain",
    });
    expect(asText.status).toBe(415);
    const foreign = await send("PUT", "/api/journal/settings", note, {
      "content-type": "application/json",
      origin: "https://evil.example",
    });
    expect(foreign.status).toBe(403);
    const res = await app.request("http://evil.example/api/journal/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tags: ["x"] }),
    });
    expect(res.status).toBe(403);
    // Through the Vite dev server: the page and the request share localhost:5173.
    const local = await send(
      "PUT",
      "http://localhost:5173/api/journal/settings",
      { tags: ["Seguiu o plano"] },
      {
        "content-type": "application/json",
        origin: "http://localhost:5173",
      },
    );
    expect(local.status).toBe(200);
    // Another program on another localhost port is not this dashboard.
    const otherPort = await send(
      "PUT",
      "http://localhost:3343/api/journal/settings",
      { tags: ["x"] },
      { "content-type": "application/json", origin: "http://localhost:8080" },
    );
    expect(otherPort.status).toBe(403);
  });

  it("guards every API write the same way, the bars import included", async () => {
    const files = [{ name: "x.csv", base64: Buffer.from("x").toString("base64") }];
    const asText = await send(
      "POST",
      "/api/bars/import",
      { files },
      {
        "content-type": "text/plain",
      },
    );
    expect(asText.status).toBe(415);
    for (const origin of ["https://evil.example", "http://localhost.evil.example", "null"]) {
      const foreign = await send(
        "POST",
        "/api/bars/import",
        { files },
        {
          "content-type": "application/json",
          origin,
        },
      );
      expect(foreign.status).toBe(403);
    }
    const rebinding = await app.request("http://evil.example/api/bars/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ files }),
    });
    expect(rebinding.status).toBe(403);
  });

  it("answers reads only on a local host name and shares them only with a localhost page", async () => {
    const rebinding = await app.request("http://evil.example/api/journal");
    expect(rebinding.status).toBe(403);
    for (const origin of ["http://localhost.evil.example", "http://127.0.0.1.nip.io"]) {
      const res = await app.request("/api/journal", { headers: { origin } });
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
    const local = await app.request("http://localhost:5173/api/journal", {
      headers: { origin: "http://localhost:5173" },
    });
    expect(local.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    const otherPort = await app.request("http://localhost:3343/api/journal", {
      headers: { origin: "http://localhost:8080" },
    });
    expect(otherPort.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("undoes an import through the API", async () => {
    const csv = [
      "symbol,side,quantity,price,executed at",
      "UNDO_X,buy,1,10,2024-02-01T15:00:00Z",
      "UNDO_X,sell,1,11,2024-02-01T15:10:00Z",
    ].join("\n");
    const imported = await send("POST", "/api/journal/import", { csv, filename: "undo.csv" });
    expect(imported.status).toBe(200);
    const source = String(imported.body.source);
    expect(source).toMatch(/^undo\.csv \(/);
    const removed = await send("POST", "/api/journal/remove", { source });
    expect(removed).toMatchObject({ status: 200, body: { removed: 2 } });
    const again = await send("POST", "/api/journal/remove", { source });
    expect(again.status).toBe(400);
    expect(String(again.body.error)).toMatch(/no imported file/);
  });

  it("takes writes only from this computer, whatever the headers claim", async () => {
    const lan = buildApp(appCtx, "0.0.0.0");
    const write = (from: string, host: string) =>
      lan.request(
        `http://${host}/api/journal/settings`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tags: ["x"] }),
        },
        { incoming: { socket: { remoteAddress: from } } },
      );
    // Another machine claiming to be localhost, with no Origin.
    expect((await write("192.168.0.20", "localhost:3343")).status).toBe(403);
    expect((await write("::ffff:192.168.0.20", "localhost:3343")).status).toBe(403);
    // This computer, over IPv4, IPv6 or IPv4-mapped IPv6.
    expect((await write("127.0.0.1", "localhost:3343")).status).toBe(200);
    expect((await write("::1", "localhost:3343")).status).toBe(200);
    expect((await write("::ffff:127.0.0.1", "localhost:3343")).status).toBe(200);
    // Bound to a LAN address, a LAN client needs no forged header: still refused.
    const ip = buildApp(appCtx, "192.168.0.10");
    const res = await ip.request(
      "http://192.168.0.10:3343/api/journal/settings",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tags: ["x"] }),
      },
      { incoming: { socket: { remoteAddress: "192.168.0.20" } } },
    );
    expect(res.status).toBe(403);
  });

  it("on a wildcard bind answers reads on IP addresses only, and not on names", async () => {
    const lan = buildApp(appCtx, "0.0.0.0");
    expect((await lan.request("http://192.168.0.10:3343/api/health")).status).toBe(200);
    expect((await lan.request("http://[fe80::1]:3343/api/health")).status).toBe(200);
    // A DNS-rebinding page can only use a name.
    expect((await lan.request("http://evil.example:3343/api/health")).status).toBe(403);
    const write = await lan.request("http://192.168.0.10:3343/api/journal/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tags: ["x"] }),
    });
    expect(write.status).toBe(403);
    // The flag, not the config file, decides: the default app stays local.
    expect((await app.request("http://192.168.0.10:3343/api/health")).status).toBe(403);
  });

  it("keeps file-system errors, and their paths, out of the browser", () => {
    const err = Object.assign(new Error("ENOENT: no such file, open '/home/someone/x'"), {
      code: "ENOENT",
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(publicMessage(err)).not.toMatch(/home/);
    expect(spy).toHaveBeenCalledWith(err);
    spy.mockRestore();
    expect(publicMessage(new Error("no header found"))).toBe("no header found");
  });

  it("refuses a request body over the limit before reading it", async () => {
    const res = await app.request("/api/journal/settings", {
      method: "PUT",
      headers: { "content-type": "application/json", "content-length": String(5_000_000) },
      body: JSON.stringify({ tags: ["x".repeat(5_000_000)] }),
    });
    expect(res.status).toBe(413);
  });
});
