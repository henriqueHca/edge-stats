/*
  Trade journal: statement parsing (Brazilian and English exports), the
  flat-to-flat round-trip rule, the performance summary, and the JSON
  persistence. Every money number here is worked out by hand in a comment.
*/
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRoundTrips,
  checkReportedMultipliers,
  decodeStatement,
  parseDuration,
  defaultJournalSettings,
  groupSummaries,
  importJournalFills,
  journalSymbol,
  keepAroundTrade,
  loadJournal,
  parseFillsCsv,
  parseNumber,
  parseSide,
  parseTimestamp,
  journalSources,
  removeJournalSource,
  saveJournalSettings,
  saveTripNote,
  summarize,
  toJournalFills,
  withNotes,
  type JournalFill,
  type JournalSettings,
  type JournalTrip,
  type TradeFill,
} from "../src";

const settings: JournalSettings = defaultJournalSettings();

function fills(list: TradeFill[]): JournalFill[] {
  return toJournalFills(list, { source: "test", storeSymbols: [] });
}

function f(
  side: "buy" | "sell",
  quantity: number,
  price: number,
  executedAt: string,
  symbol = "WINZ25",
  fee?: number,
): TradeFill {
  return { symbol, side, quantity, price, executedAt, ...(fee !== undefined ? { fee } : {}) };
}

describe("statement parsing", () => {
  it("reads a Brazilian fills export: preamble, ';', decimal comma, local time, fee columns", () => {
    const csv = [
      "Conta: 12345",
      "Período: 01/12/2025 a 05/12/2025",
      "",
      "Ativo;C/V;Qtd;Preço;Data/Hora;Corretagem;Emolumentos",
      "WINZ25;C;2;128.450;03/12/2025 10:15:03;0,00;0,50",
      "WINZ25;V;2;128.530;03/12/2025 10:41:59;0,00;0,50",
      "WDOF26;Venda;1;5.432,5;03/12/2025 11:02:00;1,20;0,30",
      "TOTAL;;;;;;",
    ].join("\n");
    const parsed = parseFillsCsv(csv);
    expect(parsed.layout).toBe("fills");
    expect(parsed.delimiter).toBe(";");
    expect(parsed.decimal).toBe(",");
    expect(parsed.fills).toHaveLength(3);
    expect(parsed.fills[0]).toEqual({
      symbol: "WINZ25",
      side: "buy",
      quantity: 2,
      price: 128450,
      fee: 0.5,
      // 10:15:03 in São Paulo (UTC-3) is 13:15:03Z
      executedAt: "2025-12-03T13:15:03.000Z",
    });
    expect(parsed.fills[2]?.price).toBe(5432.5);
    expect(parsed.fills[2]?.fee).toBeCloseTo(1.5);
    expect(parsed.columns.fee).toBe("Corretagem + Emolumentos");
    expect(parsed.skipped).toEqual([{ line: 8, reason: "no symbol (summary or blank row)" }]);
  });

  it("reads an English comma export with ISO timestamps and reports bad rows", () => {
    const csv = [
      "symbol,side,quantity,price,executed at,commission",
      "WDOF26,buy,1,5432.5,2025-12-03T14:00:00Z,1.5",
      "WDOF26,sell,1,5440,2025-12-03 11:30:00,1.5",
      "WDOF26,hold,1,5440,2025-12-03 11:31:00,0",
      "WDOF26,sell,1,5440,yesterday,0",
    ].join("\n");
    const parsed = parseFillsCsv(csv);
    expect(parsed.fills).toHaveLength(2);
    expect(parsed.fills[0]?.executedAt).toBe("2025-12-03T14:00:00.000Z");
    // No offset: local São Paulo time.
    expect(parsed.fills[1]?.executedAt).toBe("2025-12-03T14:30:00.000Z");
    expect(parsed.skipped.map((s) => s.line)).toEqual([4, 5]);
    expect(parsed.skipped[0]?.reason).toMatch(/neither buy nor sell/);
  });

  it("combines separate date and time columns", () => {
    const csv =
      "Papel;Natureza;Quantidade;Preço;Data;Hora\nBITZ25;Compra;3;530.000;04/12/2025;09:05\n";
    const parsed = parseFillsCsv(csv);
    expect(parsed.fills[0]?.executedAt).toBe("2025-12-04T12:05:00.000Z");
    expect(parsed.fills[0]?.price).toBe(530000);
  });

  it("turns a round-trip report row into its entry and exit fills", () => {
    const csv = [
      "Ativo;Abertura;Fechamento;Tempo Operação;Qtd Compra;Qtd Venda;Lado;Preço Compra;Preço Venda;Res. Operação",
      "WINZ25;03/12/2025 09:10:00;03/12/2025 09:25:30;15min;1;1;V;128.300;128.400;-20,00",
    ].join("\n");
    const parsed = parseFillsCsv(csv);
    expect(parsed.layout).toBe("round-trips");
    expect(parsed.fills).toEqual([
      {
        symbol: "WINZ25",
        side: "sell",
        quantity: 1,
        price: 128400,
        executedAt: "2025-12-03T12:10:00.000Z",
      },
      {
        symbol: "WINZ25",
        side: "buy",
        quantity: 1,
        price: 128300,
        executedAt: "2025-12-03T12:25:30.000Z",
      },
    ]);
  });

  it("names the columns it needs when no header fits", () => {
    expect(() => parseFillsCsv("a;b;c\n1;2;3\n")).toThrow(/Ativo; C\/V; Qtd; Preço/);
  });

  it("parses numbers, sides and timestamps in both conventions", () => {
    expect(parseNumber("1.234,50", ",")).toBe(1234.5);
    expect(parseNumber("1,234.50", ".")).toBe(1234.5);
    expect(parseNumber("R$ (12,30)", ",")).toBe(-12.3);
    expect(parseNumber("abc", ".")).toBeNull();
    expect(parseSide("C")).toBe("buy");
    expect(parseSide("Venda")).toBe("sell");
    expect(parseSide("SELL")).toBe("sell");
    expect(parseSide("Limite")).toBeNull();
    // Brazil had daylight time until 2019: January 2018 was UTC-2.
    expect(parseTimestamp("10/01/2018 10:00", "America/Sao_Paulo")).toBe(
      "2018-01-10T12:00:00.000Z",
    );
    expect(parseTimestamp("2025-12-03T10:00:00-03:00", "UTC")).toBe("2025-12-03T13:00:00.000Z");
  });
});

describe("symbols and fill ids", () => {
  it("maps B3 contract codes to their root, unless told otherwise", () => {
    expect(journalSymbol("WINZ25", [])).toBe("WIN");
    expect(journalSymbol("wdof26", [])).toBe("WDO");
    expect(journalSymbol("WIN$N", [])).toBe("WIN");
    expect(journalSymbol("WINFUT", [])).toBe("WIN");
    expect(journalSymbol("PETR4", [])).toBe("PETR4");
    expect(journalSymbol("WINZ25", ["WINZ25"])).toBe("WINZ25");
    expect(journalSymbol("WINZ25", [], { WINZ25: "MINI" })).toBe("MINI");
  });

  it("gives identical fills distinct, re-import-stable ids", () => {
    const list = [
      f("buy", 1, 100, "2025-12-03T13:00:00Z"),
      f("buy", 1, 100, "2025-12-03T13:00:00Z"),
    ];
    const a = fills(list);
    const b = fills(list);
    expect(a[0]?.id).not.toBe(a[1]?.id);
    expect(a.map((x) => x.id)).toEqual(b.map((x) => x.id));
  });
});

describe("round trips", () => {
  it("prices a simple WIN long with the B3 multiplier", () => {
    // +80 points × 2 contracts × R$0.20 = R$32; fees 0.5 + 0.5 = R$1 → net R$31
    const trips = buildRoundTrips(
      fills([
        f("buy", 2, 128450, "2025-12-03T13:15:00Z", "WINZ25", 0.5),
        f("sell", 2, 128530, "2025-12-03T13:42:00Z", "WINZ25", 0.5),
      ]),
      settings,
    );
    expect(trips).toHaveLength(1);
    const t = trips[0];
    expect(t).toMatchObject({
      symbol: "WIN",
      rawSymbols: ["WINZ25"],
      direction: "long",
      status: "closed",
      tradeDate: "2025-12-03",
      quantity: 2,
      maxPosition: 2,
      avgEntry: 128450,
      avgExit: 128530,
      points: 80,
      pointsTotal: 160,
      multiplier: 0.2,
      entryHour: 10,
      weekday: 3,
      durationMin: 27,
    });
    expect(t?.grossPnl).toBeCloseTo(32);
    expect(t?.netPnl).toBeCloseTo(31);
  });

  it("scales in and out, and charges the per-contract cost on every side", () => {
    // Short 1 @ 5450, add 1 @ 5460 (avg 5455), cover 1 @ 5440 and 1 @ 5430 (avg 5435).
    // 20 points × 2 × R$10 = R$400; cost R$1.25 × 4 contracts = R$5 → R$395
    const s: JournalSettings = { ...settings, contracts: { WDO: { feePerContract: 1.25 } } };
    const [t] = buildRoundTrips(
      fills([
        f("sell", 1, 5450, "2025-12-03T13:00:00Z", "WDOF26"),
        f("sell", 1, 5460, "2025-12-03T13:05:00Z", "WDOF26"),
        f("buy", 1, 5440, "2025-12-03T13:10:00Z", "WDOF26"),
        f("buy", 1, 5430, "2025-12-03T13:20:00Z", "WDOF26"),
      ]),
      s,
    );
    expect(t).toMatchObject({ direction: "short", avgEntry: 5455, avgExit: 5435, points: 20 });
    expect(t?.maxPosition).toBe(2);
    expect(t?.fees).toBeCloseTo(5);
    expect(t?.netPnl).toBeCloseTo(395);
  });

  it("splits a fill that flips the position into two trades", () => {
    const trips = buildRoundTrips(
      fills([
        f("buy", 1, 100, "2025-12-03T13:00:00Z", "X"),
        f("sell", 3, 110, "2025-12-03T13:10:00Z", "X", 3),
        f("buy", 2, 105, "2025-12-03T13:20:00Z", "X"),
      ]),
      settings,
    );
    expect(trips.map((t) => [t.direction, t.quantity, t.points])).toEqual([
      ["long", 1, 10],
      ["short", 2, 5],
    ]);
    // The flipping fill's R$3 fee splits by quantity: 1 for the close, 2 for the new short.
    expect(trips[0]?.fees).toBeCloseTo(1);
    expect(trips[1]?.fees).toBeCloseTo(2);
    expect(trips[1]?.id).toMatch(/-r$/);
    expect(trips[1]?.entryAt).toBe("2025-12-03T13:10:00Z");
  });

  it("keeps an unfinished position open, with no result", () => {
    const [t] = buildRoundTrips(
      fills([
        f("buy", 2, 100, "2025-12-03T13:00:00Z", "X"),
        f("sell", 1, 101, "2025-12-03T13:05:00Z", "X"),
      ]),
      settings,
    );
    expect(t).toMatchObject({ status: "open", netPnl: null, points: null, exitAt: null });
  });

  it("assigns trade dates from the session windows when given", () => {
    const raw = fills([
      f("buy", 1, 100, "2025-12-03T23:30:00Z", "X"),
      f("sell", 1, 101, "2025-12-03T23:40:00Z", "X"),
    ]);
    const window = {
      symbol: "X",
      sessionKey: "globex",
      tradeDate: "2025-12-04",
      startMs: Date.parse("2025-12-03T23:00:00Z"),
      endMs: Date.parse("2025-12-04T22:00:00Z"),
      isHalfDay: false,
    };
    expect(buildRoundTrips(raw, settings, { X: [window] })[0]?.tradeDate).toBe("2025-12-04");
    expect(buildRoundTrips(raw, settings)[0]?.tradeDate).toBe("2025-12-03");
  });
});

describe("performance summary", () => {
  // Five 1-lot trades on symbol X (multiplier 1): +10, -5, -5, +20, 0
  const results = [10, -5, -5, 20, 0];
  const list: TradeFill[] = results.flatMap((r, i) => [
    f("buy", 1, 100, `2025-12-0${i + 1}T13:00:00Z`, "X"),
    f("sell", 1, 100 + r, `2025-12-0${i + 1}T13:30:00Z`, "X"),
  ]);
  const trips = withNotes(buildRoundTrips(fills(list), settings), {});

  it("computes the standard journal metrics", () => {
    const s = summarize(trips);
    expect(s).toMatchObject({
      trades: 5,
      wins: 2,
      losses: 2,
      breakeven: 1,
      net: 20,
      grossProfit: 30,
      grossLoss: -10,
      avgWin: 15,
      avgLoss: -5,
      payoff: 3,
      profitFactor: 3,
      expectancy: 4,
      best: 20,
      worst: -5,
      // equity 10, 5, 0, 20, 20 → peak 10 to trough 0
      maxDrawdown: 10,
      maxConsecutiveWins: 1,
      maxConsecutiveLosses: 2,
      avgDurationMin: 30,
    });
    expect(s.winRate?.estimate).toBeCloseTo(0.4);
    expect(s.winRate?.n).toBe(5);
    expect(s.winRate?.lowSample).toBe(true);
    // Wilson 95% for 2/5
    expect(s.winRate?.ci95[0]).toBeCloseTo(0.1176, 3);
    expect(s.winRate?.ci95[1]).toBeCloseTo(0.7693, 3);
  });

  it("computes R multiples from the planned stop and groups by setup", () => {
    const first = trips[0];
    const second = trips[1];
    if (!first || !second) throw new Error("fixture");
    const notes = {
      [first.id]: { setup: "Rompimento", stopPoints: 5 },
      [second.id]: { setup: "Rompimento", stopPoints: 5, tags: ["Moveu o stop"] },
    };
    const noted = withNotes(buildRoundTrips(fills(list), settings), notes);
    expect(noted[0]?.rMultiple).toBe(2);
    expect(noted[1]?.rMultiple).toBe(-1);
    expect(summarize(noted).avgR).toBe(0.5);
    const groups = groupSummaries(noted, "setup");
    expect(groups.map((g) => [g.key, g.summary.trades, g.summary.net])).toEqual([
      ["(sem setup)", 3, 15],
      ["Rompimento", 2, 5],
    ]);
    expect(groupSummaries(noted, "tag").find((g) => g.key === "Moveu o stop")?.summary.net).toBe(
      -5,
    );
  });
});

describe("persistence", () => {
  it("deduplicates re-imports and keeps notes and settings as JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-stats-journal-"));
    const list = fills([
      f("buy", 1, 100, "2025-12-03T13:00:00Z"),
      f("sell", 1, 110, "2025-12-03T13:30:00Z"),
    ]);
    expect(importJournalFills(dir, list)).toMatchObject({
      added: 2,
      duplicates: 0,
      total: 2,
      symbols: ["WIN"],
    });
    expect(importJournalFills(dir, list)).toMatchObject({ added: 0, duplicates: 2, total: 2 });

    const tripId = list[0]?.id ?? "";
    saveTripNote(dir, tripId, {
      setup: " Rompimento ",
      tags: ["FOMO", "FOMO", " "],
      notes: "entrei cedo",
      rating: 3,
    });
    expect(loadJournal(dir).notes[tripId]).toMatchObject({
      setup: "Rompimento",
      tags: ["FOMO"],
      notes: "entrei cedo",
      rating: 3,
    });
    expect(saveTripNote(dir, tripId, { setup: "", tags: [] })).toBeNull();
    expect(loadJournal(dir).notes[tripId]).toBeUndefined();
    expect(() => saveTripNote(dir, tripId, { rating: 9 })).toThrow();

    saveJournalSettings(dir, { contracts: { WIN: { feePerContract: 0.25 } } });
    const s = loadJournal(dir).settings;
    expect(s.contracts.WIN).toEqual({ feePerContract: 0.25 });
    expect(s.setups).toContain("Rompimento");
    expect(() => saveJournalSettings(dir, { timeZone: "Mars/Olympus" })).toThrow(/time zone/);
    expect(JSON.parse(readFileSync(join(dir, "journal", "fills.json"), "utf8")).fills).toHaveLength(
      2,
    );
  });
});

describe("Profit operations report (anonymized real export)", () => {
  // Windows-1252, CRLF, a preamble, one row per closed operation, open
  // positions at the end, entry/exit to the minute and holding time to the second.
  const bytes = readFileSync(join(import.meta.dirname, "fixtures", "profit-operacoes.csv"));
  const parsed = parseFillsCsv(decodeStatement(bytes));

  it("decodes Windows-1252 and finds the header under the preamble", () => {
    expect(decodeStatement(bytes)).toContain("Preço Compra");
    expect(decodeStatement(new TextEncoder().encode("\uFEFFPreço"))).toBe("Preço");
    expect(parsed.layout).toBe("round-trips");
    expect(parsed.columns).toMatchObject({
      buyPrice: "Preço Compra",
      sellPrice: "Preço Venda",
      tripQuantity: "Qtd Compra",
      duration: "Tempo Operação",
      reportedResult: "Res. Operação",
      fee: "Comissões",
    });
    expect(parsed.skipped).toEqual([{ line: 16, reason: "position still open (no exit time)" }]);
    expect(parsed.reported).toHaveLength(10);
  });

  it("rebuilds every operation as one trade with the report's own result", () => {
    const trips = buildRoundTrips(
      toJournalFills(parsed.fills, { source: "profit", storeSymbols: [] }),
      settings,
    );
    expect(trips).toHaveLength(10);
    // An entry printed in the minute its predecessor left moves to just after that exit.
    const inMinute = (at: string, printed: string): boolean => {
      const d = Date.parse(at) - Date.parse(printed);
      return d >= 0 && d < 60_000;
    };
    for (const r of parsed.reported) {
      const t = trips.find(
        (x) => inMinute(x.entryAt, r.entryAt) && x.rawSymbols.includes(r.symbol),
      );
      expect(t, `${r.symbol} ${r.entryAt}`).toBeDefined();
      expect(t?.exitAt).toBe(r.exitAt);
      expect(t?.grossPnl).toBeCloseTo(r.result, 1);
    }
    // 13:58 → 13:58 held 18s: the exit is refined to the second.
    const quick = trips.find((t) => t.entryAt === "2026-12-01T16:58:00.000Z");
    expect(quick?.exitAt).toBe("2026-12-01T16:58:18.000Z");
    expect(quick?.durationMin).toBeCloseTo(0.3);
    // Back-to-back operations sharing a minute stay separate trades.
    expect(trips.filter((t) => t.symbol === "WDO" && t.tradeDate === "2026-12-02")).toHaveLength(2);
    expect(trips.filter((t) => t.symbol === "WIN" && t.tradeDate === "2026-12-04")).toHaveLength(2);
  });

  it("checks the contract multipliers against the report and adopts what it proves", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-stats-profit-"));
    const checks = checkReportedMultipliers(dir, parsed.reported, []);
    expect(checks.map((c) => [c.symbol, c.status, c.implied])).toEqual([
      ["BIT", "ok", 0.01],
      ["RBRR11", "ok", 1],
      ["WDO", "ok", 10],
      ["WIN", "ok", 0.2],
    ]);

    saveJournalSettings(dir, { contracts: { WIN: { multiplier: 0.5 } } });
    // The first row is a 10-lot short that lost 185 points: at 5 per point, -9,250.
    const odd = { ...parsed.reported[0]!, symbol: "XYZ", result: -5 * 185 * 10 };
    const again = checkReportedMultipliers(dir, [...parsed.reported, odd], []);
    expect(again.find((c) => c.symbol === "WIN")?.status).toBe("mismatch");
    expect(again.find((c) => c.symbol === "XYZ")).toMatchObject({ status: "adopted", implied: 5 });
    expect(loadJournal(dir).settings.contracts).toEqual({
      WIN: { multiplier: 0.5 },
      XYZ: { multiplier: 5 },
    });
  });

  it("parses holding times as reports print them", () => {
    expect(parseDuration("1min26s")).toBe(86_000);
    expect(parseDuration("18s")).toBe(18_000);
    expect(parseDuration("2h27min40s")).toBe((2 * 3600 + 27 * 60 + 40) * 1000);
    expect(parseDuration("1h1min")).toBe(3_660_000);
    expect(parseDuration("3m27d8h")).toBe((90 + 27) * 86_400_000 + 8 * 3_600_000);
    expect(parseDuration(" - ")).toBeNull();
    expect(parseDuration("soon")).toBeNull();
  });
});

describe("Profit order list (anonymized real export)", () => {
  // Every order of the day, executed or not, with bracket ("Estratégia")
  // stops and targets that are created with the entry and fill later.
  const bytes = readFileSync(join(import.meta.dirname, "fixtures", "profit-ordens.csv"));
  const parsed = parseFillsCsv(decodeStatement(bytes));

  it("reads executed orders at their fill time, not their creation time", () => {
    expect(parsed.layout).toBe("fills");
    expect(parsed.columns).toMatchObject({
      quantity: "Qtd Executada",
      price: "Preço Médio",
      dateTime: "Última Atualização",
    });
    expect(parsed.fills).toHaveLength(33);
    expect(parsed.skipped).toHaveLength(26);
    expect(new Set(parsed.skipped.map((s) => s.reason))).toEqual(new Set(["order not executed"]));
    // A sell stop placed at 16:34:41.776 that filled at 17:01:28.304.
    expect(parsed.fills.some((x) => x.executedAt === "2026-12-07T20:01:28.304Z")).toBe(true);
    // (16:34:41.776 is when the buy that opened that position filled.)
    const at1634 = parsed.fills.filter((x) => x.executedAt === "2026-12-07T19:34:41.776Z");
    expect(at1634.map((x) => x.side)).toEqual(["buy"]);
  });

  it("rebuilds the day's WDO trades", () => {
    const trips = buildRoundTrips(
      toJournalFills(parsed.fills, { source: "ordens", storeSymbols: [] }),
      settings,
    );
    // multiplier 10: +4 × 5, +6.1875 × 8, +7.4375 × 8, and 13 contracts scaled out to 17:01
    expect(trips.map((t) => [t.direction, t.quantity, t.grossPnl])).toEqual([
      ["long", 5, 200],
      ["short", 8, 495],
      ["short", 8, 595],
      ["long", 13, 1375],
    ]);
    expect(trips.at(-1)?.exitAt).toBe("2026-12-07T20:01:28.304Z");
  });
});

describe("the same day from two kinds of export", () => {
  // An operations report rounds to the minute; an order list has the fills.
  const report = fills([
    f("buy", 1, 100, "2025-12-03T13:00:00Z"),
    f("sell", 1, 110, "2025-12-03T13:30:00Z"),
  ]);
  const orders = fills([
    f("buy", 1, 100, "2025-12-03T13:00:12.250Z"),
    f("sell", 1, 110, "2025-12-03T13:30:41.500Z"),
  ]);
  const otherDay = fills([
    f("buy", 1, 100, "2025-12-04T13:00:12.250Z"),
    f("sell", 1, 105, "2025-12-04T13:10:00.100Z"),
  ]);

  it("lets an order list replace a report's trades, moving their notes", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-stats-overlap-"));
    importJournalFills(dir, report, { layout: "round-trips" });
    saveTripNote(dir, report[0]!.id, { setup: "Rompimento" });
    const r = importJournalFills(dir, [...orders, ...otherDay], { layout: "fills" });
    expect(r).toMatchObject({ added: 4, total: 4, kept: [] });
    expect(r.replaced).toEqual([
      { symbol: "WIN", date: "2025-12-03", removed: 2, added: 2, notesMoved: 1, notesLost: 0 },
    ]);
    expect(loadJournal(dir).notes[orders[0]!.id]?.setup).toBe("Rompimento");
    expect(loadJournal(dir).fills.map((x) => x.layout)).toEqual([
      "fills",
      "fills",
      "fills",
      "fills",
    ]);
  });

  it("leaves out a report's day the order list already covers", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-stats-overlap-"));
    importJournalFills(dir, orders, { layout: "fills" });
    const r = importJournalFills(dir, report, { layout: "round-trips" });
    expect(r).toMatchObject({ added: 0, total: 2, replaced: [] });
    expect(r.kept).toEqual([{ symbol: "WIN", date: "2025-12-03", skipped: 2 }]);
    // the same file again is plain deduplication, not a conflict
    const again = importJournalFills(dir, orders, { layout: "fills" });
    expect(again).toMatchObject({ added: 0, duplicates: 2, replaced: [], kept: [] });
  });

  // A midday order list (the morning's trade) and the evening's report (the
  // whole day): the report's afternoon trade is not in the order list.
  const afternoonReport = fills([
    f("buy", 1, 100, "2025-12-03T13:00:00Z"),
    f("sell", 1, 110, "2025-12-03T13:30:00Z"),
    f("sell", 2, 120, "2025-12-03T17:58:00Z"),
    f("buy", 2, 115, "2025-12-03T18:20:00Z"),
  ]);

  it("keeps the report's trades a midday order list does not cover", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-stats-overlap-"));
    importJournalFills(dir, orders, { layout: "fills" });
    const r = importJournalFills(dir, afternoonReport, { layout: "round-trips" });
    expect(r).toMatchObject({ added: 2, total: 4, replaced: [] });
    expect(r.kept).toEqual([{ symbol: "WIN", date: "2025-12-03", skipped: 2 }]);
    expect(loadJournal(dir).fills.map((x) => [x.side, x.layout])).toEqual([
      ["buy", "fills"],
      ["sell", "fills"],
      ["sell", "round-trips"],
      ["buy", "round-trips"],
    ]);
  });

  it("replaces only the report trades a later order list covers, in either order", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-stats-overlap-"));
    importJournalFills(dir, afternoonReport, { layout: "round-trips" });
    saveTripNote(dir, afternoonReport[2]!.id, { notes: "tarde" });
    const r = importJournalFills(dir, orders, { layout: "fills" });
    expect(r).toMatchObject({ added: 2, total: 4, kept: [] });
    expect(r.replaced).toEqual([
      { symbol: "WIN", date: "2025-12-03", removed: 2, added: 2, notesMoved: 0, notesLost: 0 },
    ]);
    // the afternoon trade and its note are untouched
    expect(loadJournal(dir).notes[afternoonReport[2]!.id]?.notes).toBe("tarde");
  });

  it("merges two exports of the same kind with no fill in common", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-stats-overlap-"));
    const morning = fills([
      f("buy", 1, 100, "2025-12-03T13:00:12Z"),
      f("sell", 1, 110, "2025-12-03T13:30:41Z"),
    ]);
    const afternoon = fills([
      f("sell", 1, 120, "2025-12-03T17:00:00Z"),
      f("buy", 1, 118, "2025-12-03T17:20:00Z"),
    ]);
    importJournalFills(dir, morning, { layout: "fills" });
    const r = importJournalFills(dir, afternoon, { layout: "fills" });
    expect(r).toMatchObject({ added: 2, total: 4, replaced: [], kept: [] });
  });
});

describe("order lists exported twice", () => {
  // Profit order list rows: the same order (ClOrdID) is partially executed in
  // the first export and complete in the second.
  const order = (
    id: string,
    side: "buy" | "sell",
    quantity: number,
    price: number,
    executedAt: string,
  ): TradeFill => ({ ...f(side, quantity, price, executedAt), orderId: `0000000:${id}` });

  it("counts a partially executed order once, with its final quantity", () => {
    const dir = mkdtempSync(join(tmpdir(), "edge-stats-orders-"));
    const first = fills([
      order("O1", "buy", 2, 100, "2025-12-03T13:01:00Z"),
      order("O2", "sell", 1, 110, "2025-12-03T13:06:00Z"),
    ]);
    const second = fills([
      order("O1", "buy", 2, 100, "2025-12-03T13:01:00Z"),
      order("O2", "sell", 2, 109.5, "2025-12-03T13:09:00Z"),
    ]);
    importJournalFills(dir, first, { layout: "fills" });
    const r = importJournalFills(dir, second, { layout: "fills" });
    expect(r).toMatchObject({ added: 0, updated: 1, duplicates: 1, total: 2 });
    const stored = loadJournal(dir).fills;
    expect(stored.map((x) => [x.side, x.quantity, x.price])).toEqual([
      ["buy", 2, 100],
      ["sell", 2, 109.5],
    ]);
    // the order keeps its first id, so a note on its trade stays
    expect(stored[1]!.id).toBe(first[1]!.id);
    // the older export again changes nothing
    expect(importJournalFills(dir, first, { layout: "fills" })).toMatchObject({
      added: 0,
      updated: 0,
      total: 2,
    });
  });
});

describe("two kinds of export, the cases a trader runs into", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "edge-stats-recon-"));
  // 13:05 UTC is 10:05 in São Paulo: every trade here is one trading day.
  const middayList = fills([f("buy", 1, 100, "2025-12-03T13:05:10.200Z")]); // exit still open
  const eveningReport = fills([
    f("buy", 1, 100, "2025-12-03T13:05:00Z"),
    f("sell", 1, 110, "2025-12-03T14:30:00Z"),
    f("sell", 1, 120, "2025-12-03T17:00:00Z"),
    f("buy", 1, 118, "2025-12-03T17:10:00Z"),
  ]);

  it("completes a trade a midday order list caught open, in either order", () => {
    const a = dir();
    importJournalFills(a, middayList, { layout: "fills" });
    saveTripNote(a, middayList[0]!.id, { setup: "Rompimento" });
    const r = importJournalFills(a, eveningReport, { layout: "round-trips" });
    expect(r).toMatchObject({ added: 4, total: 4, kept: [], conflicts: [] });
    expect(r.replaced).toEqual([
      { symbol: "WIN", date: "2025-12-03", removed: 1, added: 2, notesMoved: 1, notesLost: 0 },
    ]);
    const tripsA = buildRoundTrips(loadJournal(a).fills, settings);
    expect(tripsA.map((t) => [t.status, t.netPnl])).toEqual([
      ["closed", 2],
      ["closed", 0.4],
    ]);
    expect(loadJournal(a).notes[eveningReport[0]!.id]?.setup).toBe("Rompimento");

    const b = dir();
    importJournalFills(b, eveningReport, { layout: "round-trips" });
    const r2 = importJournalFills(b, middayList, { layout: "fills" });
    expect(r2).toMatchObject({ added: 0, total: 4, replaced: [] });
    expect(r2.kept).toEqual([{ symbol: "WIN", date: "2025-12-03", skipped: 1 }]);
    expect(
      buildRoundTrips(loadJournal(b).fills, settings).every((t) => t.status === "closed"),
    ).toBe(true);
  });

  it("never lets a trade caught open reach into later days", () => {
    const d = dir();
    importJournalFills(d, middayList, { layout: "fills" });
    // the next day only from a report, the day after from an order list
    const nextDayReport = fills([
      f("buy", 1, 100, "2025-12-04T13:00:00Z"),
      f("sell", 1, 105, "2025-12-04T13:30:00Z"),
      f("sell", 1, 106, "2025-12-04T18:00:00Z"),
      f("buy", 1, 104, "2025-12-04T18:20:00Z"),
    ]);
    const thirdDayList = fills([
      f("buy", 1, 100, "2025-12-05T12:30:05Z"),
      f("sell", 1, 101, "2025-12-05T13:00:09Z"),
    ]);
    importJournalFills(d, nextDayReport, { layout: "round-trips" });
    const r = importJournalFills(d, thirdDayList, { layout: "fills" });
    expect(r).toMatchObject({ added: 2, replaced: [], kept: [] });
    expect(loadJournal(d).fills).toHaveLength(7);
  });

  it("keeps a report trade that starts just after an order list trade ends", () => {
    const d = dir();
    const list = fills([
      f("buy", 1, 100, "2025-12-03T14:58:10Z"),
      f("sell", 1, 102, "2025-12-03T14:59:50Z"),
    ]);
    const report = fills([
      f("buy", 1, 100, "2025-12-03T14:58:00Z"),
      f("sell", 1, 102, "2025-12-03T14:59:00Z"),
      f("buy", 1, 103, "2025-12-03T15:00:00Z"),
      f("sell", 1, 104, "2025-12-03T15:04:00Z"),
    ]);
    importJournalFills(d, list, { layout: "fills" });
    const r = importJournalFills(d, report, { layout: "round-trips" });
    expect(r).toMatchObject({ added: 2, total: 4, replaced: [], conflicts: [] });
    expect(r.kept).toEqual([{ symbol: "WIN", date: "2025-12-03", skipped: 2 }]);
  });

  it("keeps both and reports a conflict when overlapping trades do not match", () => {
    const d = dir();
    importJournalFills(
      d,
      fills([f("buy", 2, 100, "2025-12-03T13:00:10Z"), f("sell", 2, 110, "2025-12-03T13:30:20Z")]),
      { layout: "fills" },
    );
    const r = importJournalFills(
      d,
      fills([f("buy", 1, 100, "2025-12-03T13:00:00Z"), f("sell", 1, 110, "2025-12-03T13:30:00Z")]),
      { layout: "round-trips" },
    );
    expect(r).toMatchObject({ added: 2, total: 4, replaced: [], kept: [] });
    expect(r.conflicts).toEqual([{ symbol: "WIN", date: "2025-12-03", trades: 1 }]);
  });

  it("moves the notes of every trade a replaced run held, reversals included", () => {
    const d = dir();
    // imported before the journal recorded the kind of export (no layout)
    const legacy = fills([
      f("buy", 1, 100, "2025-12-03T13:00:00Z"),
      f("sell", 2, 110, "2025-12-03T13:10:00Z"),
      f("buy", 1, 105, "2025-12-03T13:20:00Z"),
    ]);
    importJournalFills(d, legacy);
    saveTripNote(d, legacy[0]!.id, { setup: "A" });
    saveTripNote(d, `${legacy[1]!.id}-r`, { setup: "B" });
    const list = fills([
      f("buy", 1, 100, "2025-12-03T13:00:20Z"),
      f("sell", 2, 110, "2025-12-03T13:10:15Z"),
      f("buy", 1, 105, "2025-12-03T13:20:30Z"),
    ]);
    const r = importJournalFills(d, list, { layout: "fills" });
    expect(r.replaced).toEqual([
      { symbol: "WIN", date: "2025-12-03", removed: 3, added: 3, notesMoved: 2, notesLost: 0 },
    ]);
    const notes = loadJournal(d).notes;
    expect(notes[list[0]!.id]?.setup).toBe("A");
    expect(notes[`${list[1]!.id}-r`]?.setup).toBe("B");
    expect(notes[legacy[0]!.id]).toBeUndefined();
  });

  it("records the kind of export on fills imported before it was recorded", () => {
    const d = dir();
    const list = fills([
      f("buy", 1, 100, "2025-12-03T13:00:20Z"),
      f("sell", 1, 110, "2025-12-03T13:10:15Z"),
    ]);
    importJournalFills(d, list);
    const r = importJournalFills(d, list, { layout: "fills" });
    expect(r).toMatchObject({ added: 0, duplicates: 2 });
    expect(loadJournal(d).fills.map((x) => x.layout)).toEqual(["fills", "fills"]);
  });
});

describe("order ids outside an order list", () => {
  it("does not read an order column in a file of executions", () => {
    const csv = [
      "Ativo;C/V;Qtd;Preço;Data/Hora;Número Ordem",
      "WINZ26;C;2;128000;01/12/2026 10:00:01;555",
      "WINZ26;C;3;128005;01/12/2026 10:00:02;555",
      "WINZ26;V;5;128100;01/12/2026 10:05:00;556",
    ].join("\n");
    const parsed = parseFillsCsv(csv, { timeZone: "America/Sao_Paulo" });
    expect(parsed.fills.every((x) => x.orderId === undefined)).toBe(true);
    const d = mkdtempSync(join(tmpdir(), "edge-stats-orderid-"));
    const r = importJournalFills(d, fills(parsed.fills), { layout: parsed.layout });
    expect(r).toMatchObject({ added: 3, duplicates: 0 });
    const [trip] = buildRoundTrips(loadJournal(d).fills, settings);
    expect(trip).toMatchObject({ status: "closed", quantity: 5 });
  });

  it("does not take one day's order for another day's with the same number", () => {
    const d = mkdtempSync(join(tmpdir(), "edge-stats-orderid-"));
    const day = (date: string, price: number) =>
      fills([
        { ...f("buy", 1, price, `${date}T13:00:00Z`), orderId: "15" },
        { ...f("sell", 1, price + 10, `${date}T13:10:00Z`), orderId: "16" },
      ]);
    importJournalFills(d, day("2025-12-03", 100), { layout: "fills" });
    const r = importJournalFills(d, day("2025-12-04", 200), { layout: "fills" });
    expect(r).toMatchObject({ added: 2, updated: 0 });
    expect(loadJournal(d).fills).toHaveLength(4);
  });
});

describe("matching trade by trade, the cases the review reproduced", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "edge-stats-match-"));
  const shape = (d: string) =>
    buildRoundTrips(loadJournal(d).fills, settings).map((t) => [t.direction, t.quantity]);

  // 11:00 in São Paulo. The list has one scalp; the report has it and the
  // next one, a minute later at other prices, which the list never saw.
  const list = fills([
    f("buy", 2, 100, "2025-12-03T14:00:10Z"),
    f("sell", 2, 102, "2025-12-03T14:00:40Z"),
  ]);
  const report = fills([
    f("buy", 2, 100, "2025-12-03T14:00:00Z"),
    f("sell", 2, 102, "2025-12-03T14:00:30Z"),
    f("buy", 2, 107, "2025-12-03T14:01:00Z"),
    f("sell", 2, 101, "2025-12-03T14:01:20Z"),
  ]);

  it("never lets a trade one export lacks stand in for its neighbour", () => {
    const a = dir();
    importJournalFills(a, list, { layout: "fills" });
    const r = importJournalFills(a, report, { layout: "round-trips" });
    expect(r).toMatchObject({ added: 2, total: 4, replaced: [] });
    expect(r.kept).toEqual([{ symbol: "WIN", date: "2025-12-03", skipped: 2 }]);
    const pnl = buildRoundTrips(loadJournal(a).fills, settings).map((t) => t.grossPnl);
    expect(pnl[0]).toBeCloseTo(0.8);
    expect(pnl[1]).toBeCloseTo(-2.4);

    const b = dir();
    importJournalFills(b, report, { layout: "round-trips" });
    saveTripNote(b, report[2]!.id, { setup: "Violinada" });
    const r2 = importJournalFills(b, list, { layout: "fills" });
    expect(r2.replaced).toEqual([
      { symbol: "WIN", date: "2025-12-03", removed: 2, added: 2, notesMoved: 0, notesLost: 0 },
    ]);
    const j = loadJournal(b);
    expect(j.fills).toHaveLength(4);
    expect(j.notes[report[2]!.id]?.setup).toBe("Violinada");
  });

  it("moves each note to the trade it belongs to when two similar trades are close", () => {
    const d = dir();
    importJournalFills(d, report, { layout: "round-trips" });
    saveTripNote(d, report[2]!.id, { setup: "Violinada" });
    const both = fills([
      f("buy", 2, 100, "2025-12-03T14:00:10Z"),
      f("sell", 2, 102, "2025-12-03T14:00:40Z"),
      f("buy", 2, 107, "2025-12-03T14:01:05Z"),
      f("sell", 2, 101, "2025-12-03T14:01:25Z"),
    ]);
    const r = importJournalFills(d, both, { layout: "fills" });
    expect(r.replaced[0]).toMatchObject({ removed: 4, added: 4, notesMoved: 1 });
    const notes = loadJournal(d).notes;
    expect(notes[both[2]!.id]?.setup).toBe("Violinada");
    expect(notes[both[0]!.id]).toBeUndefined();
  });

  it("matches a reversal made with one order against the report's two operations", () => {
    const orders = fills([
      f("sell", 10, 1000, "2025-12-03T12:22:14Z"),
      f("buy", 20, 990, "2025-12-03T12:24:40Z"),
      f("sell", 10, 985, "2025-12-03T12:31:20Z"),
    ]);
    const ops = fills([
      f("sell", 10, 1000, "2025-12-03T12:22:00Z"),
      f("buy", 10, 990, "2025-12-03T12:24:00Z"),
      f("buy", 10, 990, "2025-12-03T12:24:00.001Z"),
      f("sell", 10, 985, "2025-12-03T12:31:00Z"),
    ]);
    const a = dir();
    importJournalFills(a, orders, { layout: "fills" });
    const r = importJournalFills(a, ops, { layout: "round-trips" });
    expect(r).toMatchObject({ added: 0, total: 3, conflicts: [] });
    expect(shape(a)).toEqual([
      ["short", 10],
      ["long", 10],
    ]);

    const b = dir();
    importJournalFills(b, ops, { layout: "round-trips" });
    saveTripNote(b, ops[2]!.id, { setup: "Virada" });
    const r2 = importJournalFills(b, orders, { layout: "fills" });
    expect(r2).toMatchObject({ added: 3, total: 3, conflicts: [] });
    expect(r2.replaced[0]).toMatchObject({ removed: 4, notesMoved: 1 });
    expect(shape(b)).toEqual([
      ["short", 10],
      ["long", 10],
    ]);
    // The reversal's second trade is named after the reversing fill.
    expect(loadJournal(b).notes[`${orders[1]!.id}-r`]?.setup).toBe("Virada");
  });

  it("keeps a report's operations apart when one re-enters in the minute the last one left", () => {
    const csv = [
      "Ativo;Abertura;Fechamento;Tempo Operação;Qtd Compra;Qtd Venda;Lado;Preço Compra;Preço Venda",
      "WINZ26;01/12/2026 10:00;01/12/2026 10:05;5min5s;1;1;C;128.000,00;128.050,00",
      "WINZ26;01/12/2026 10:05;01/12/2026 10:09;3min50s;1;1;C;128.010,00;128.045,00",
    ].join("\n");
    const parsed = parseFillsCsv(csv, { timeZone: "America/Sao_Paulo" });
    expect(parsed.layout).toBe("round-trips");
    const ops = fills(parsed.fills);
    const orders = fills([
      f("buy", 1, 128000, "2026-12-01T13:00:05Z", "WINZ26"),
      f("sell", 1, 128050, "2026-12-01T13:05:04Z", "WINZ26"),
      f("buy", 1, 128010, "2026-12-01T13:05:40Z", "WINZ26"),
      f("sell", 1, 128045, "2026-12-01T13:09:30Z", "WINZ26"),
    ]);
    const alone = dir();
    importJournalFills(alone, ops, { layout: "round-trips" });
    expect(shape(alone)).toEqual([
      ["long", 1],
      ["long", 1],
    ]);
    // The same file again adds nothing: the moved entry keeps its id.
    expect(
      importJournalFills(
        alone,
        fills(parseFillsCsv(csv, { timeZone: "America/Sao_Paulo" }).fills),
        {
          layout: "round-trips",
        },
      ),
    ).toMatchObject({ added: 0, duplicates: 4 });

    for (const [first, second] of [
      [ops, orders],
      [orders, ops],
    ] as const) {
      const d = dir();
      importJournalFills(d, first, { layout: first === ops ? "round-trips" : "fills" });
      const r = importJournalFills(d, second, { layout: second === ops ? "round-trips" : "fills" });
      expect(r.conflicts).toEqual([]);
      expect(loadJournal(d).fills).toHaveLength(4);
      expect(shape(d)).toEqual([
        ["long", 1],
        ["long", 1],
      ]);
    }
  });

  it("reads the order id of an order list in English", () => {
    const csv = [
      "Order ID;Symbol;Side;Status;Filled Qty;Price;Time",
      "555;WINZ26;Buy;Filled;2;128000;01/12/2026 10:00:01",
    ].join("\n");
    const parsed = parseFillsCsv(csv, { timeZone: "America/Sao_Paulo" });
    expect(parsed.fills[0]?.orderId).toBe("555");
  });

  it("updates a partial order even when the next day reused its number", () => {
    const d = dir();
    const order = (id: string, side: "buy" | "sell", qty: number, price: number, at: string) => ({
      ...f(side, qty, price, at),
      orderId: id,
    });
    importJournalFills(d, fills([order("15", "buy", 1, 100, "2025-12-01T13:00:00Z")]), {
      layout: "fills",
    });
    importJournalFills(
      d,
      fills([
        order("15", "buy", 1, 200, "2025-12-02T13:00:00Z"),
        order("16", "sell", 1, 210, "2025-12-02T13:10:00Z"),
      ]),
      { layout: "fills" },
    );
    const r = importJournalFills(
      d,
      fills([
        order("15", "buy", 2, 100, "2025-12-01T13:00:30Z"),
        order("17", "sell", 2, 105, "2025-12-01T13:20:00Z"),
      ]),
      { layout: "fills" },
    );
    expect(r).toMatchObject({ added: 1, updated: 1 });
    expect(shape(d)).toEqual([
      ["long", 2],
      ["long", 1],
    ]);
  });

  it("does not trip on a fill whose time cannot be read", () => {
    const d = dir();
    importJournalFills(d, fills([f("buy", 1, 100, "not a time")]), { layout: "fills" });
    expect(() =>
      importJournalFills(d, fills([f("buy", 1, 100, "2025-12-03T13:00:00Z")]), {
        layout: "round-trips",
      }),
    ).not.toThrow();
  });
});

describe("the bars kept around a trade", () => {
  it("keeps the trade when it falls in the last bar", () => {
    const rows = Array.from({ length: 3780 }, (_, i) => ({ ts: i * 60_000 }));
    const last = 3779 * 60_000;
    const trip = { entryTs: last + 10_000, exitTs: last + 40_000 } as JournalTrip;
    const kept = keepAroundTrade(rows, trip);
    expect(kept.at(-1)?.ts).toBe(last);
  });
});

describe("undoing an import", () => {
  it("lists the files and removes the fills one of them brought", () => {
    const d = mkdtempSync(join(tmpdir(), "edge-stats-undo-"));
    const one = toJournalFills([f("buy", 1, 100, "2025-12-03T13:00:00Z")], {
      source: "ordens.csv (aaa111)",
      storeSymbols: [],
    });
    const two = toJournalFills(
      [f("sell", 1, 101, "2025-12-03T14:00:00Z"), f("buy", 1, 99, "2025-12-04T14:00:00Z")],
      { source: "operacoes.csv (bbb222)", storeSymbols: [] },
    );
    importJournalFills(d, one, { layout: "fills" });
    importJournalFills(d, two, { layout: "fills" });
    expect(journalSources(d).map((x) => [x.source, x.fills])).toEqual([
      ["operacoes.csv (bbb222)", 2],
      ["ordens.csv (aaa111)", 1],
    ]);
    expect(() => removeJournalSource(d, "nada.csv")).toThrow(/no imported file/);
    expect(removeJournalSource(d, "bbb222")).toEqual({
      source: "operacoes.csv (bbb222)",
      removed: 2,
      total: 1,
    });
    expect(removeJournalSource(d, "ordens.csv")).toMatchObject({ removed: 1, total: 0 });
  });
});
