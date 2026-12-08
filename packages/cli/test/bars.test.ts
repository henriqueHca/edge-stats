/*
  `edgestats bars import` and POST /api/bars/import: a Profit export goes
  into the import folder, its root becomes a configured B3 symbol in
  edge-stats.config.json, the bars sync, and the journal can measure the
  trades they cover, but only against bars of the contract each trade was
  executed in.
*/
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  Store,
  importJournalFills,
  parseProfitBars,
  loadConfig,
  toJournalFills,
  type JournalView,
  type TripBarsResult,
} from "@luxalgo/edge-stats";
import { buildApp } from "../src/commands/serve";
import type { BarsImportResult } from "../src/commands/bars";
import type { CliContext } from "../src/context";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const fixture = join(
  repoRoot,
  "packages",
  "core",
  "test",
  "fixtures",
  "profit-bars-WINZ26-1min.csv",
);

let root: string;
let ctx: CliContext;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "edge-stats-bars-"));
  writeFileSync(
    join(root, "edge-stats.config.json"),
    JSON.stringify({ dataDir: ".edge-stats", symbols: [], recencyWindow: 100 }, null, 2),
  );
  const loaded = loadConfig(root);
  mkdirSync(join(loaded.dataDir, "calendar"), { recursive: true });
  copyFileSync(
    join(repoRoot, "data", "holidays", "b3.json"),
    join(loaded.dataDir, "calendar", "b3.json"),
  );
  ctx = {
    config: loaded.config,
    configPath: loaded.configPath,
    rootDir: loaded.rootDir,
    dataDir: loaded.dataDir,
    store: await Store.open(loaded.dataDir),
    presets: [],
  };
  // Two trades inside the export's hour: one in WINZ26 (the export), one in WINV26.
  const at = (hhmm: string) => `2026-12-01T${hhmm}:00-03:00`;
  const fills = toJournalFills(
    [
      { symbol: "WINZ26", side: "sell", quantity: 10, price: 180770, executedAt: at("09:22") },
      { symbol: "WINZ26", side: "buy", quantity: 10, price: 180955, executedAt: at("09:24") },
      { symbol: "WINV26", side: "buy", quantity: 1, price: 179000, executedAt: at("09:30") },
      { symbol: "WINV26", side: "sell", quantity: 1, price: 179100, executedAt: at("09:32") },
    ],
    { source: "test", storeSymbols: [] },
  );
  importJournalFills(ctx.dataDir, fills);
}, 60_000);

afterAll(async () => {
  await ctx.store.close();
  rmSync(root, { recursive: true, force: true });
});

async function post<T>(path: string, payload: unknown): Promise<{ status: number; body: T }> {
  const res = await buildApp(ctx).request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: (await res.json()) as T };
}

describe("POST /api/bars/import", () => {
  it("imports a Profit export, configures the symbol and covers the matching trade", async () => {
    const base64 = readFileSync(fixture).toString("base64");
    const { status, body } = await post<BarsImportResult>("/api/bars/import", {
      files: [{ name: "WINZ26_F_0_1min.csv", base64 }],
    });
    expect(status).toBe(200);
    expect(body.errors).toEqual([]);
    expect(body.files[0]).toMatchObject({ contract: "WINZ26", bars: 37, added: true });
    expect(body.symbols).toEqual([
      {
        symbol: "WIN",
        configured: true,
        conflict: null,
        timeframes: [{ tf: "1m", bars: 37, from: "2026-12-01", to: "2026-12-01" }],
      },
    ]);
    // the WINV26 trade is not measured against WINZ26 bars
    expect(body.coverage).toEqual([
      { symbol: "WIN", trades: 2, withBars: 1, missingDays: ["2026-12-01"] },
    ]);

    const onDisk = JSON.parse(readFileSync(ctx.configPath, "utf8")) as {
      recencyWindow: number;
      symbols: { symbol: string; adapter: string; exchange: string }[];
    };
    expect(onDisk.recencyWindow).toBe(100);
    expect(onDisk.symbols).toMatchObject([{ symbol: "WIN", adapter: "profit", exchange: "B3" }]);

    const view = (await (await buildApp(ctx).request("/api/journal")).json()) as JournalView;
    const z = view.trips.find((t) => t.rawSymbols[0] === "WINZ26")!;
    // short 180770; bars 09:22-09:24 span 180745 … 181040
    expect(z.mfe).toBe(25);
    expect(z.mae).toBe(270);
    expect(z.excursionTf).toBe("1m");
    const chart = (await (
      await buildApp(ctx).request(`/api/journal/trips/${z.id}/bars`)
    ).json()) as TripBarsResult;
    expect(chart.bars.length).toBeGreaterThan(20);
    expect(chart.tf).toBe("1m");
    const v = view.trips.find((t) => t.rawSymbols[0] === "WINV26")!;
    expect(v.mae).toBeNull();
    const none = (await (
      await buildApp(ctx).request(`/api/journal/trips/${v.id}/bars`)
    ).json()) as TripBarsResult;
    expect(none.bars).toEqual([]);
  });

  it("does not duplicate a re-imported export, and rejects other files", async () => {
    const base64 = readFileSync(fixture).toString("base64");
    const again = await post<BarsImportResult>("/api/bars/import", {
      files: [{ name: "again.csv", base64 }],
    });
    expect(again.body.files[0]?.added).toBe(false);
    expect(again.body.symbols[0]?.timeframes).toMatchObject([{ tf: "1m", bars: 37 }]);
    expect(again.body.symbols[0]?.configured).toBe(false);

    const bad = await post<BarsImportResult>("/api/bars/import", {
      files: [{ name: "x.csv", base64: Buffer.from("Ativo;Abertura\n").toString("base64") }],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.errors).toHaveLength(1);
    expect((await post("/api/bars/import", { files: [] })).status).toBe(400);
  });

  it("keeps 5-minute exports beside 1-minute ones and measures each trade on the finest", async () => {
    // A 5-minute export of the same contract reaching back to 30/11, where
    // there are no 1-minute bars, and overlapping 01/12, where there are.
    const rows: string[] = [];
    for (const [day, base] of [
      ["30/11/2026", 179000],
      ["01/12/2026", 170000],
    ] as const) {
      for (let k = 7; k >= 0; k -= 1) {
        const hh = 10 + Math.floor((k * 5) / 60);
        const mm = String((k * 5) % 60).padStart(2, "0");
        const p = base + k * 10;
        rows.push(`WINZ26;${day};${hh}:${mm}:00;${p},00;${p + 50},00;${p - 50},00;${p},00;0;100`);
      }
    }
    // a trade on 30/11, 10:07 → 10:12 (inside the 10:05 and 10:10 bars)
    importJournalFills(
      ctx.dataDir,
      toJournalFills(
        [
          {
            symbol: "WINZ26",
            side: "buy",
            quantity: 1,
            price: 179060,
            executedAt: "2026-11-30T10:07:00-03:00",
          },
          {
            symbol: "WINZ26",
            side: "sell",
            quantity: 1,
            price: 179100,
            executedAt: "2026-11-30T10:12:00-03:00",
          },
        ],
        { source: "test", storeSymbols: [] },
      ),
    );
    const { status, body } = await post<BarsImportResult>("/api/bars/import", {
      files: [
        { name: "WINZ26_F_0_5min.csv", base64: Buffer.from(rows.join("\r\n")).toString("base64") },
      ],
    });
    expect(status).toBe(200);
    expect(body.files[0]).toMatchObject({ contract: "WINZ26", tfMinutes: 5, bars: 16 });
    expect(body.symbols[0]?.timeframes).toEqual([
      { tf: "1m", bars: 37, from: "2026-12-01", to: "2026-12-01" },
      { tf: "5m", bars: 16, from: "2026-11-30", to: "2026-12-01" },
    ]);

    const view = (await (await buildApp(ctx).request("/api/journal")).json()) as JournalView;
    const old = view.trips.find((t) => t.tradeDate === "2026-11-30")!;
    // bar k opens at 10:(5k) at 179000 + 10k, ±50: the 10:05 and 10:10 bars
    // span 178960 … 179070, so a long from 179060 went 100 against, 10 for
    expect(old.excursionTf).toBe("5m");
    expect(old.mae).toBe(100);
    expect(old.mfe).toBe(10);
    const chart = (await (
      await buildApp(ctx).request(`/api/journal/trips/${old.id}/bars`)
    ).json()) as TripBarsResult;
    expect(chart.tf).toBe("5m");
    // 01/12 still reads the 1-minute bars
    const z = view.trips.find((t) => t.rawSymbols[0] === "WINZ26" && t.tradeDate === "2026-12-01")!;
    expect(z.excursionTf).toBe("1m");
    expect(z.mae).toBe(270);
  });

  it("switches the trade chart between bar sizes, aggregating from finer imports", async () => {
    const view = (await (await buildApp(ctx).request("/api/journal")).json()) as JournalView;
    const z = view.trips.find((t) => t.rawSymbols[0] === "WINZ26" && t.tradeDate === "2026-12-01")!;
    const old = view.trips.find((t) => t.tradeDate === "2026-11-30")!;
    const chart = async (id: string, q: string) => {
      const res = await buildApp(ctx).request(`/api/journal/trips/${id}/bars${q}`);
      return { status: res.status, body: (await res.json()) as TripBarsResult };
    };

    // 01/12 09:22: only the 1m bars cover the trade (the 5m test export starts
    // at 10:00), so every coarser size is built from 1m
    const menu = (await chart(z.id, "")).body;
    expect(menu.tf).toBe("1m");
    expect(menu.timeframes).toEqual([
      { tf: "1m", source: "stored", from: null },
      { tf: "5m", source: "aggregated", from: "1m" },
      { tf: "15m", source: "aggregated", from: "1m" },
      { tf: "30m", source: "aggregated", from: "1m" },
      { tf: "60m", source: "aggregated", from: "1m" },
    ]);

    // 15m from the fixture's 1m bars: the 09:15 bucket is 09:15 … 09:29
    const m15 = (await chart(z.id, "?tf=15m")).body;
    // (±40 bars of 15m reach the 10:00 … 10:35 5m bars, the rest is from 1m)
    expect(m15).toMatchObject({ tf: "15m", source: "aggregated", aggregatedFrom: ["1m", "5m"] });
    const ones = parseProfitBars(readFileSync(fixture, "latin1")).bars.filter(
      (b) => b.ts >= Date.UTC(2026, 11, 1, 12, 15) && b.ts < Date.UTC(2026, 11, 1, 12, 30),
    );
    expect(m15.bars.find((b) => b.ts === Date.UTC(2026, 11, 1, 12, 15))).toEqual({
      ts: Date.UTC(2026, 11, 1, 12, 15),
      open: ones[0]!.open,
      high: Math.max(...ones.map((b) => b.high)),
      low: Math.min(...ones.map((b) => b.low)),
      close: ones.at(-1)!.close,
      volume: ones.reduce((a, b) => a + b.volume, 0),
    });
    // where the 5m export covers the trade it is read as stored
    expect((await chart(old.id, "?tf=5m")).body).toMatchObject({ tf: "5m", source: "stored" });

    // 30/11: only 5m, so 1m is unavailable and falls back to the nearest
    const back = (await chart(old.id, "?tf=1m")).body;
    expect(back).toMatchObject({ tf: "5m", requestedTf: "1m", source: "stored" });
    expect(back.timeframes.find((t) => t.tf === "1m")?.source).toBe("none");
    // 60m around the 30/11 trade: 30/11 built from 5m, 01/12 from 1m
    const h1 = (await chart(old.id, "?tf=60m")).body;
    expect(h1).toMatchObject({ tf: "60m", source: "aggregated", aggregatedFrom: ["1m", "5m"] });
    expect(h1.bars.find((b) => b.ts === Date.UTC(2026, 10, 30, 13))).toMatchObject({
      open: 179000,
      high: 179120,
      low: 178950,
      close: 179070,
      volume: 800,
    });

    // windows: the whole session, then a week back
    const day = (await chart(z.id, "?tf=1m&window=day")).body;
    expect(day.window).toBe("day");
    expect(day.bars).toHaveLength(37);
    const week = (await chart(z.id, "?tf=5m&window=week")).body;
    expect(new Set(week.bars.map((b) => new Date(b.ts).getUTCDate()))).toEqual(new Set([30, 1]));

    expect((await chart(z.id, "?tf=abc")).status).toBe(400);
    expect((await chart(z.id, "?window=year")).status).toBe(400);
  });
});

describe("exports that are not what they claim", () => {
  it("refuses an asset code that is not one, before it can name a symbol or a folder", async () => {
    const before = readFileSync(ctx.configPath, "utf8");
    for (const code of ["../../..", "../../../..", "Q/../../ZZ", "AB,CD", "W N"]) {
      const csv = `${code};01/12/2026;10:00:00;1,00;1,00;1,00;1,00;0;1\n`;
      const res = await post<BarsImportResult & { error: string }>("/api/bars/import", {
        files: [{ name: "evil.csv", base64: Buffer.from(csv).toString("base64") }],
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/not an asset code/);
    }
    // nothing changed: config, journal and bars are all still there
    expect(readFileSync(ctx.configPath, "utf8")).toBe(before);
    const view = (await (await buildApp(ctx).request("/api/journal")).json()) as JournalView;
    expect(view.trips.length).toBeGreaterThan(0);
    expect(ctx.store.barTimeframes("WIN")).toContain("1m");
  });
});

describe("a roll week", () => {
  it("keeps every contract whole, so a trade is drawn over its own contract", async () => {
    // WINV26 out-trades WINZ26 on 01/12 (three times the contracts), so the
    // rolled WIN series takes WINV26 that day.
    const z = parseProfitBars(readFileSync(fixture, "latin1")).bars;
    const lines = [...z]
      .reverse()
      .map((b) => {
        const local = new Date(b.ts - 3 * 3_600_000).toISOString();
        const hhmm = local.slice(11, 19);
        const p = (x: number) => (x - 1500).toFixed(2).replace(".", ",");
        return `WINV26;01/12/2026;${hhmm};${p(b.open)};${p(b.high)};${p(b.low)};${p(b.close)};0;${b.volume * 3}`;
      })
      .join("\n");
    const res = await post<BarsImportResult>("/api/bars/import", {
      files: [{ name: "WINV26.csv", base64: Buffer.from(lines).toString("base64") }],
    });
    expect(res.status).toBe(200);
    const rolled = await ctx.store.one(
      `SELECT count(*) AS n FROM bars WHERE symbol = 'WIN' AND tf = '1m' AND contract = 'WINV26'`,
    );
    expect(Number(rolled?.n)).toBe(37);

    const view = (await (await buildApp(ctx).request("/api/journal")).json()) as JournalView;
    const trade = view.trips.find(
      (t) => t.rawSymbols[0] === "WINZ26" && t.entryTs === Date.parse("2026-12-01T09:22:00-03:00"),
    )!;
    // still measured and drawn on WINZ26's own 1-minute bars
    expect(trade).toMatchObject({ mae: 270, mfe: 25, excursionTf: "1m" });
    const chart = (await (
      await buildApp(ctx).request(`/api/journal/trips/${trade.id}/bars?tf=1m`)
    ).json()) as TripBarsResult;
    expect(chart).toMatchObject({ tf: "1m", source: "stored" });
    expect(chart.bars.find((b) => b.ts === Date.UTC(2026, 11, 1, 12, 22))?.close).toBe(180880);
    // and the WINV26 trade now has its bars too
    const v = view.trips.find((t) => t.rawSymbols[0] === "WINV26")!;
    expect(v.mae).not.toBeNull();
  });
});
