/*
  Profit chart exports: an excerpt of a real WINZ26 1-minute export (Profit
  Pro, "Exportar dados"; prices only), the parser, the roll by daily volume,
  and the sync that rebuilds a symbol from its export folder.
*/
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  Store,
  configSchema,
  continuousProfitSeries,
  parseProfitBars,
  profitRoot,
  saveProfitExport,
  syncSymbols,
  type ParsedProfitBars,
} from "../src/index";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const fixture = join(here, "fixtures", "profit-bars-WINZ26-1min.csv");

describe("parseProfitBars", () => {
  it("reads a real export: newest first, decimal comma, Brasília bar-open times", () => {
    const p = parseProfitBars(readFileSync(fixture, "latin1"));
    expect(p.contract).toBe("WINZ26");
    expect(p.root).toBe("WIN");
    expect(p.tfMinutes).toBe(1);
    expect(p.skipped).toEqual([]);
    expect(p.bars).toHaveLength(37);
    // ascending, one per minute
    for (let i = 1; i < p.bars.length; i += 1) {
      expect(p.bars[i]!.ts).toBeGreaterThan(p.bars[i - 1]!.ts);
    }
    // WINZ26;01/12/2026;09:22:00;180885,00;180900,00;180745,00;180880,00;2241149601,00;61974
    const bar = p.bars.find((b) => b.ts === Date.UTC(2026, 11, 1, 12, 22));
    expect(bar).toEqual({
      ts: Date.UTC(2026, 11, 1, 12, 22),
      open: 180885,
      high: 180900,
      low: 180745,
      close: 180880,
      volume: 61974,
    });
  });

  it("skips a header line and accepts hh:mm times", () => {
    const p = parseProfitBars(
      "Ativo;Data;Hora;Abertura;Máximo;Mínimo;Fechamento;Volume;Quantidade\r\n" +
        "WDOF27;01/12/2026;09:01;5.600,50;5601;5599,5;5600;100,00;3\r\n" +
        "WDOF27;01/12/2026;09:00;5600;5601;5599;5600,5;100,00;2\r\n",
    );
    expect(p.contract).toBe("WDOF27");
    expect(p.root).toBe("WDO");
    expect(p.bars.map((b) => b.open)).toEqual([5600, 5600.5]);
  });

  it("refuses daily exports, mixed assets and other files", () => {
    expect(() => parseProfitBars("WINZ26;01/12/2026;180000;181000;179000;180500;1;2\n")).toThrow(
      /1 minuto|intraday/,
    );
    expect(() =>
      parseProfitBars(
        "WINZ26;01/12/2026;09:00:00;1;1;1;1;1;1\nWDOF27;01/12/2026;09:00:00;1;1;1;1;1;1\n",
      ),
    ).toThrow(/one asset/);
    expect(() => parseProfitBars("Ativo;Abertura;Fechamento\nWINZ26;x;y\n")).toThrow(
      /not a Profit chart export/,
    );
  });

  it("rolls contract codes up to their root", () => {
    expect(profitRoot("WINZ26")).toBe("WIN");
    expect(profitRoot("WDOF27")).toBe("WDO");
    expect(profitRoot("BITZ26")).toBe("BIT");
    expect(profitRoot("WIN$N")).toBe("WIN");
    expect(profitRoot("PETR4")).toBe("PETR4");
  });
});

function file(contract: string, rows: [string, number, number][]): ParsedProfitBars {
  // rows: [dd/mm/yyyy hh:mm, close, volume]
  const text = rows
    .map(([at, close, vol]) => {
      const [d, t] = at.split(" ");
      return `${contract};${d};${t};${close};${close};${close};${close};0;${vol}`;
    })
    .join("\n");
  return parseProfitBars(text);
}

describe("continuousProfitSeries", () => {
  it("takes each day from the contract with the most volume that day", () => {
    const v = file("WINV26", [
      ["14/10/2026 09:00", 100, 50],
      ["14/10/2026 09:01", 101, 50],
      ["15/10/2026 09:00", 102, 10],
    ]);
    const z = file("WINZ26", [
      ["14/10/2026 09:00", 200, 5],
      ["15/10/2026 09:00", 202, 80],
      ["15/10/2026 09:01", 203, 80],
    ]);
    const series = continuousProfitSeries([v, z], "WIN");
    expect(series.map((s) => [s.contract, s.bar.close])).toEqual([
      ["WINV26", 100],
      ["WINV26", 101],
      ["WINZ26", 202],
      ["WINZ26", 203],
    ]);
  });

  it("lets the export that reaches further win where two overlap", () => {
    const early = file("WINZ26", [
      ["01/12/2026 09:00", 100, 1],
      ["01/12/2026 09:01", 101, 1], // exported while the bar was forming
    ]);
    const late = file("WINZ26", [
      ["01/12/2026 09:01", 105, 9],
      ["01/12/2026 09:02", 106, 9],
    ]);
    const closes = (fs: ParsedProfitBars[]) =>
      continuousProfitSeries(fs, "WIN").map((s) => s.bar.close);
    expect(closes([early, late])).toEqual([100, 105, 106]);
    expect(closes([late, early])).toEqual([100, 105, 106]);
  });
});

describe("profit adapter", () => {
  it("saves exports once and rebuilds the symbol from the folder on every sync", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "edge-stats-profit-bars-"));
    try {
      mkdirSync(join(dataDir, "calendar"), { recursive: true });
      copyFileSync(
        join(repoRoot, "data", "holidays", "b3.json"),
        join(dataDir, "calendar", "b3.json"),
      );
      const bytes = readFileSync(fixture);
      const first = saveProfitExport(dataDir, "WINZ26_F_0_1min.csv", bytes);
      expect(first).toMatchObject({
        contract: "WINZ26",
        root: "WIN",
        bars: 37,
        from: "2026-12-01",
        to: "2026-12-01",
        added: true,
      });
      expect(saveProfitExport(dataDir, "copy.csv", bytes).added).toBe(false);
      expect(() => saveProfitExport(dataDir, "x.csv", Buffer.from("hello"))).toThrow();

      const config = configSchema.parse({
        dataDir,
        symbols: [
          { symbol: "WIN", adapter: "profit", assetClass: "future", exchange: "B3", tf: "1m" },
        ],
      });
      const store = await Store.open(dataDir);
      try {
        const count = async () =>
          Number((await store.one("SELECT count(*) AS n FROM bars WHERE symbol = 'WIN'"))?.n);
        await syncSymbols(store, config);
        expect(await count()).toBe(37);
        // a second, longer export of the same contract: overlap is not duplicated
        writeFileSync(
          join(dataDir, "imports", "profit", "later.csv"),
          "WINZ26;01/12/2026;09:40:00;180300,00;180400,00;180200,00;180350,00;0;10\n" +
            readFileSync(fixture, "latin1"),
        );
        await syncSymbols(store, config);
        expect(await count()).toBe(38);
        const row = await store.one(
          `SELECT contract FROM bars WHERE symbol = 'WIN' AND ts = ${Date.UTC(2026, 11, 1, 12, 22)}`,
        );
        expect(row?.contract).toBe("WINZ26");
      } finally {
        await store.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
