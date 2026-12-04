/*
  Calendar edge cases as first-class tests: DST transitions, holidays,
  half days, overnight sessions, 24/7 crypto weeks. A wrong holiday beats
  no feature — these are the cases where session-stats clones die.
*/
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { holidayCalendarSchema } from "../src/calendar/data";
import { resolveSessions } from "../src/calendar/sessions";
import type { SymbolConfig } from "../src/config";
import { symbolConfigSchema } from "../src/config";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const nyse = holidayCalendarSchema.parse(
  JSON.parse(readFileSync(join(repoRoot, "data", "holidays", "nyse.json"), "utf8")),
);
const cme = holidayCalendarSchema.parse(
  JSON.parse(readFileSync(join(repoRoot, "data", "holidays", "cme.json"), "utf8")),
);

function sym(
  partial: Partial<SymbolConfig> & { symbol: string; assetClass: SymbolConfig["assetClass"] },
): SymbolConfig {
  return symbolConfigSchema.parse({ adapter: "csv", ...partial });
}

const equity = sym({ symbol: "TEST_STK", assetClass: "equity" });
const future = sym({ symbol: "TEST_FUT", assetClass: "future" });
const crypto = sym({ symbol: "TEST_BTC", assetClass: "crypto" });
const fx = sym({ symbol: "TEST_FX", assetClass: "forex" });

const utcMs = (iso: string) => Date.parse(iso);

describe("NYSE RTH sessions", () => {
  it("shifts UTC boundaries across the 2024 spring-forward transition", () => {
    const windows = resolveSessions({
      symbol: equity,
      sessionKey: "rth",
      from: "2024-03-07",
      to: "2024-03-12",
      holidays: nyse,
    });
    const byDate = new Map(windows.map((w) => [w.tradeDate, w]));
    // EST before the transition: 09:30 ET = 14:30 UTC
    expect(byDate.get("2024-03-08")?.startMs).toBe(utcMs("2024-03-08T14:30:00Z"));
    // EDT after (DST began 2024-03-10): 09:30 ET = 13:30 UTC
    expect(byDate.get("2024-03-11")?.startMs).toBe(utcMs("2024-03-11T13:30:00Z"));
    expect(byDate.get("2024-03-11")?.endMs).toBe(utcMs("2024-03-11T20:00:00Z"));
    // no weekend sessions
    expect(byDate.has("2024-03-09")).toBe(false);
    expect(byDate.has("2024-03-10")).toBe(false);
  });

  it("shifts back across the 2024 fall-back transition", () => {
    const windows = resolveSessions({
      symbol: equity,
      sessionKey: "rth",
      from: "2024-11-01",
      to: "2024-11-04",
      holidays: nyse,
    });
    const byDate = new Map(windows.map((w) => [w.tradeDate, w]));
    expect(byDate.get("2024-11-01")?.startMs).toBe(utcMs("2024-11-01T13:30:00Z"));
    expect(byDate.get("2024-11-04")?.startMs).toBe(utcMs("2024-11-04T14:30:00Z"));
  });

  it("skips MLK 2024 and truncates the Thanksgiving half day", () => {
    const jan = resolveSessions({
      symbol: equity,
      sessionKey: "rth",
      from: "2024-01-08",
      to: "2024-01-19",
      holidays: nyse,
    });
    expect(jan).toHaveLength(9);
    expect(jan.some((w) => w.tradeDate === "2024-01-15")).toBe(false);

    const nov = resolveSessions({
      symbol: equity,
      sessionKey: "rth",
      from: "2024-11-27",
      to: "2024-11-29",
      holidays: nyse,
    });
    const byDate = new Map(nov.map((w) => [w.tradeDate, w]));
    expect(byDate.has("2024-11-28")).toBe(false); // Thanksgiving
    const half = byDate.get("2024-11-29");
    expect(half?.isHalfDay).toBe(true);
    expect(half?.endMs).toBe(utcMs("2024-11-29T18:00:00Z")); // 13:00 EST
  });
});

describe("CME Globex sessions", () => {
  it("opens Sunday evening for the Monday trade date, DST-aware", () => {
    const windows = resolveSessions({
      symbol: future,
      sessionKey: "globex",
      from: "2024-03-07",
      to: "2024-03-12",
      holidays: cme,
    });
    const byDate = new Map(windows.map((w) => [w.tradeDate, w]));
    // pre-DST: 18:00 EST = 23:00 UTC; 17:00 EST close = 22:00 UTC
    expect(byDate.get("2024-03-08")?.startMs).toBe(utcMs("2024-03-07T23:00:00Z"));
    expect(byDate.get("2024-03-08")?.endMs).toBe(utcMs("2024-03-08T22:00:00Z"));
    // Monday's session opens SUNDAY 18:00, already EDT: 22:00 UTC
    expect(byDate.get("2024-03-11")?.startMs).toBe(utcMs("2024-03-10T22:00:00Z"));
    expect(byDate.get("2024-03-11")?.endMs).toBe(utcMs("2024-03-11T21:00:00Z"));
  });

  it("closes Globex early on the Thanksgiving half day", () => {
    const windows = resolveSessions({
      symbol: future,
      sessionKey: "globex",
      from: "2024-11-28",
      to: "2024-11-28",
      holidays: cme,
    });
    expect(windows).toHaveLength(1);
    expect(windows[0]?.isHalfDay).toBe(true);
    expect(windows[0]?.startMs).toBe(utcMs("2024-11-27T23:00:00Z"));
    expect(windows[0]?.endMs).toBe(utcMs("2024-11-28T18:00:00Z")); // 13:00 EST halt
  });

  it("has no session on Good Friday", () => {
    const windows = resolveSessions({
      symbol: future,
      sessionKey: "globex",
      from: "2024-03-29",
      to: "2024-03-29",
      holidays: cme,
    });
    expect(windows).toHaveLength(0);
  });
});

describe("24/7 and FX sessions", () => {
  it("crypto UTC day sessions include weekends and honor 24:00", () => {
    const windows = resolveSessions({
      symbol: crypto,
      sessionKey: "utc",
      from: "2024-03-04",
      to: "2024-03-10",
      holidays: null,
    });
    expect(windows).toHaveLength(7);
    const sat = windows.find((w) => w.tradeDate === "2024-03-09");
    expect(sat?.startMs).toBe(utcMs("2024-03-09T00:00:00Z"));
    expect(sat?.endMs).toBe(utcMs("2024-03-10T00:00:00Z"));
  });

  it("FX Sydney is an overnight UTC window", () => {
    const windows = resolveSessions({
      symbol: fx,
      sessionKey: "sydney",
      from: "2024-03-05",
      to: "2024-03-05",
      holidays: null,
    });
    expect(windows[0]?.startMs).toBe(utcMs("2024-03-04T21:00:00Z"));
    expect(windows[0]?.endMs).toBe(utcMs("2024-03-05T06:00:00Z"));
  });

  it("rejects unknown session keys with the available list", () => {
    expect(() =>
      resolveSessions({
        symbol: equity,
        sessionKey: "globex",
        from: "2024-01-02",
        to: "2024-01-02",
        holidays: nyse,
      }),
    ).toThrow(/available: rth/);
  });
});

describe("B3 sessions", () => {
  const b3 = holidayCalendarSchema.parse(
    JSON.parse(readFileSync(join(repoRoot, "data", "holidays", "b3.json"), "utf8")),
  );
  const win = sym({ symbol: "TEST_WIN", assetClass: "future", exchange: "B3" });
  const dates = (from: string, to: string, symbol = win) =>
    resolveSessions({ symbol, sessionKey: "rth", from, to, holidays: b3 });

  it("skips Carnival and opens late at 13:00 on Ash Wednesday", () => {
    const windows = dates("2025-02-28", "2025-03-06");
    const byDate = new Map(windows.map((w) => [w.tradeDate, w]));
    expect([...byDate.keys()]).toEqual(["2025-02-28", "2025-03-05", "2025-03-06"]);
    // Brasília is UTC-3 with no DST since 2019: 09:00 = 12:00Z, 18:30 = 21:30Z
    expect(byDate.get("2025-02-28")?.startMs).toBe(utcMs("2025-02-28T12:00:00Z"));
    expect(byDate.get("2025-02-28")?.endMs).toBe(utcMs("2025-02-28T21:30:00Z"));
    expect(byDate.get("2025-02-28")?.isHalfDay).toBe(false);
    const ash = byDate.get("2025-03-05");
    expect(ash?.isHalfDay).toBe(true);
    expect(ash?.startMs).toBe(utcMs("2025-03-05T16:00:00Z")); // 13:00 BRT
    expect(ash?.endMs).toBe(utcMs("2025-03-05T21:30:00Z"));
  });

  it("follows Brazilian daylight time while it existed (through early 2019)", () => {
    // BRST (UTC-2) in January 2018, BRT (UTC-3) in July 2018
    expect(dates("2018-01-10", "2018-01-10")[0]?.startMs).toBe(utcMs("2018-01-10T11:00:00Z"));
    expect(dates("2018-07-10", "2018-07-10")[0]?.startMs).toBe(utcMs("2018-07-10T12:00:00Z"));
  });

  it("stops observing São Paulo local holidays from 2022", () => {
    expect(dates("2021-01-25", "2021-01-25")).toHaveLength(0);
    expect(dates("2022-01-25", "2022-01-25")).toHaveLength(1);
    expect(dates("2019-07-09", "2019-07-09")).toHaveLength(0);
    expect(dates("2020-07-09", "2020-07-09")).toHaveLength(1); // holiday moved to May in 2020
    expect(dates("2024-07-09", "2024-07-09")).toHaveLength(1);
  });

  it("treats 20 November as a trading day in 2023 and a national holiday from 2024", () => {
    expect(dates("2019-11-20", "2019-11-20")).toHaveLength(0);
    expect(dates("2023-11-20", "2023-11-20")).toHaveLength(1);
    expect(dates("2024-11-20", "2024-11-20")).toHaveLength(0);
  });

  it("has no session on Christmas Eve or the last business day of the year", () => {
    expect(dates("2023-12-25", "2023-12-29").map((w) => w.tradeDate)).toEqual([
      "2023-12-26",
      "2023-12-27",
      "2023-12-28",
    ]);
    expect(dates("2024-12-23", "2024-12-31").map((w) => w.tradeDate)).toEqual([
      "2024-12-23",
      "2024-12-26",
      "2024-12-27",
      "2024-12-30",
    ]);
  });

  it("lists every holiday on a weekday, once, inside the declared coverage", () => {
    const seen = new Set<string>();
    for (const h of b3.holidays) {
      expect(seen.has(h.date)).toBe(false);
      seen.add(h.date);
      expect(new Date(`${h.date}T00:00:00Z`).getUTCDay() % 6).not.toBe(0);
      expect(h.date >= b3.coverage.from && h.date <= b3.coverage.to).toBe(true);
    }
    expect(b3.halfDays.every((h) => h.open === "13:00" && h.close === undefined)).toBe(true);
  });

  it("lets a symbol override the close while keeping the B3 calendar", () => {
    const custom = sym({
      symbol: "TEST_WIN2",
      assetClass: "future",
      exchange: "B3",
      sessions: {
        rth: { start: "09:00", end: "18:25", tz: "America/Sao_Paulo", overnight: false },
      },
    });
    const windows = dates("2025-03-03", "2025-03-06", custom);
    expect(windows.map((w) => w.tradeDate)).toEqual(["2025-03-05", "2025-03-06"]);
    expect(windows[1]?.endMs).toBe(utcMs("2025-03-06T21:25:00Z"));
  });
});

describe("holiday calendar schema", () => {
  const base = {
    exchange: "X",
    version: "1",
    sources: [],
    coverage: { from: "2024-01-01", to: "2024-12-31" },
    holidays: [],
  };

  it("accepts an early close, a late open, or both — but not neither", () => {
    const entry = { date: "2024-02-14", name: "x" };
    const ok = (extra: object) =>
      holidayCalendarSchema.safeParse({ ...base, halfDays: [{ ...entry, ...extra }] }).success;
    expect(ok({ close: "13:00" })).toBe(true);
    expect(ok({ open: "13:00" })).toBe(true);
    expect(ok({ open: "11:00", close: "15:00" })).toBe(true);
    expect(ok({})).toBe(false);
  });
});
