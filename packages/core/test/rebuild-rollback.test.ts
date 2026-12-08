/*
  A rebuild whose swap fails, and whose undo fails too, must never delete
  the symbol's previous bars: they stay in tmp/ and the error says where.
  renameSync is wrapped so a test can make chosen moves fail, as an
  antivirus or indexer holding a folder does on Windows.
*/
import type * as fs from "node:fs";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const failMoves: ((from: string, to: string) => boolean)[] = [];

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof fs>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      if (failMoves.some((f) => f(String(from), String(to)))) {
        throw Object.assign(new Error(`EBUSY: resource busy, rename '${from}'`), {
          code: "EBUSY",
        });
      }
      real.renameSync(from, to);
    },
  };
});

const { Store } = await import("../src/store/store");

const bar = (ts: number, close: number) => ({
  symbol: "WIN",
  tf: "1m",
  ts,
  open: close,
  high: close,
  low: close,
  close,
  volume: 1,
});

describe("rebuilding a symbol's bars when the swap fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "edge-stats-rollback-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps the previous bars aside when they cannot be put back", async () => {
    const store = await Store.open(dir);
    try {
      await store.rebuildSymbolBars("WIN", async (staging) => {
        await store.ingestBars([bar(0, 1), bar(60_000, 2)], null, staging);
      });
      expect(store.barTimeframes("WIN")).toEqual(["1m"]);

      // Moving the new bars in fails, and so does moving the old ones back.
      failMoves.push(
        (from) => from.includes("rebuild-"),
        (from) => from.includes("previous-"),
      );
      await expect(
        store.rebuildSymbolBars("WIN", async (staging) => {
          await store.ingestBars([bar(0, 9)], null, staging);
        }),
      ).rejects.toThrow(/could not be put back: they are kept in .*previous-/);
      failMoves.length = 0;

      const tmp = join(dir, "tmp");
      const aside = readdirSync(tmp).filter((n) => n.startsWith("previous-"));
      expect(aside).toHaveLength(1);
      expect(existsSync(join(tmp, aside[0] ?? "", "symbol=WIN"))).toBe(true);
    } finally {
      failMoves.length = 0;
      await store.close();
    }
  });

  it("puts the previous bars back when only the swap fails", async () => {
    const d = mkdtempSync(join(tmpdir(), "edge-stats-rollback-"));
    const store = await Store.open(d);
    try {
      await store.rebuildSymbolBars("WIN", async (staging) => {
        await store.ingestBars([bar(0, 1), bar(60_000, 2)], null, staging);
      });
      failMoves.push((from) => from.includes("rebuild-"));
      await expect(
        store.rebuildSymbolBars("WIN", async (staging) => {
          await store.ingestBars([bar(0, 9)], null, staging);
        }),
      ).rejects.toThrow(/EBUSY/);
      failMoves.length = 0;
      const rows = await store.all("SELECT close FROM bars WHERE symbol = 'WIN' ORDER BY ts");
      expect(rows.map((r) => Number(r.close))).toEqual([1, 2]);
    } finally {
      failMoves.length = 0;
      await store.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});
