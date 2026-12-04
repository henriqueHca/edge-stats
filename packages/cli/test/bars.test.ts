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
        bars: 37,
        from: "2026-12-01",
        to: "2026-12-01",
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
    const chart = (await (
      await buildApp(ctx).request(`/api/journal/trips/${z.id}/bars`)
    ).json()) as TripBarsResult;
    expect(chart.bars.length).toBeGreaterThan(20);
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
    expect(again.body.symbols[0]?.bars).toBe(37);
    expect(again.body.symbols[0]?.configured).toBe(false);

    const bad = await post<BarsImportResult>("/api/bars/import", {
      files: [{ name: "x.csv", base64: Buffer.from("Ativo;Abertura\n").toString("base64") }],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.errors).toHaveLength(1);
    expect((await post("/api/bars/import", { files: [] })).status).toBe(400);
  });
});
