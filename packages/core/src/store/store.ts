/*
  The store: one DuckDB file per data directory plus hive-partitioned
  parquet for raw bars (symbol / timeframe / year). Everything lives on the
  user's disk; `edgestats export` can hand any of it back out because it
  was never anywhere else.

  Layout under <dataDir>/:
    edge-stats.duckdb   sessions, features, watermarks, events, meta, alerts
    bars/               parquet partitions: symbol=X/tf=1m/year=2024/*.parquet
    calendar/           holiday + half-day calendars this store derives with
    events/             macro event dates (FOMC, CPI, NFP, OPEX, …)
    presets/            the preset catalog this store serves
    tmp/                scratch files for ingest (safe to delete)
*/
import {
  mkdirSync,
  existsSync,
  readdirSync,
  renameSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { BAR_SERIES_NAME } from "../config";
import { createHash, randomUUID } from "node:crypto";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { sqlNum, sqlPath, sqlStr } from "../util/sql";
import { asInt, asNum, asStr } from "../util/values";
import { ENGINE_VERSION } from "../version";

export interface BarRow {
  symbol: string;
  tf: string;
  /** UTC epoch milliseconds of the bar's open. */
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Underlying futures contract, when applicable (roll detection reads this). */
  contract?: string | null;
}

export interface IngestResult {
  inserted: number;
  skipped: number;
  minTs: number | null;
  maxTs: number | null;
}

function hasParquet(dir: string): boolean {
  if (!existsSync(dir)) return false;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) stack.push(full);
      else if (name.endsWith(".parquet")) return true;
    }
  }
  return false;
}

/**
 * The stored series of one contract of a symbol (WIN~WINZ26). File-backed
 * sources that roll contracts into one series (Profit) also keep each
 * contract whole, so a trade is drawn over its own contract even on days
 * the rolled series took the other one.
 */
export function contractSeriesName(symbol: string, contract: string): string {
  return `${symbol}~${contract}`;
}

/** A bar size as it names a folder (tf=5m): digits and a unit, nothing else. */
function checkTf(tf: string): string {
  if (!/^\d{1,4}[a-z]{1,3}$/.test(tf)) throw new Error(`not a valid bar size: ${tf}`);
  return tf;
}

export class Store {
  private constructor(
    readonly dataDir: string,
    private readonly instance: DuckDBInstance,
    private readonly conn: DuckDBConnection,
  ) {}

  static async open(dataDir: string): Promise<Store> {
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(dataDir, "bars"), { recursive: true });
    mkdirSync(join(dataDir, "tmp"), { recursive: true });
    const instance = await DuckDBInstance.create(join(dataDir, "edge-stats.duckdb"));
    const conn = await instance.connect();
    const store = new Store(dataDir, instance, conn);
    await store.ensureSchema();
    await store.refreshBarsView();
    return store;
  }

  get barsDir(): string {
    return join(this.dataDir, "bars");
  }

  get tmpDir(): string {
    return join(this.dataDir, "tmp");
  }

  /**
   * A symbol's folder under bars/. Refuses any name that is not a plain
   * folder name inside bars/, so no caller can read or delete outside it
   * whatever reaches it (the config schema already holds symbols to
   * SYMBOL_NAME; this is the last line before the file system). A
   * contract series (WIN~WINZ26) lives beside its symbol.
   */
  symbolDir(symbol: string): string {
    if (!BAR_SERIES_NAME.test(symbol)) throw new Error(`not a valid symbol name: ${symbol}`);
    const dir = resolve(this.barsDir, `symbol=${symbol}`);
    if (dirname(dir) !== resolve(this.barsDir)) {
      throw new Error(`not a valid symbol name: ${symbol}`);
    }
    return dir;
  }

  /**
   * The parquet globs for (symbol, tf) in the given years, existing
   * partitions only. Reading through these instead of the `bars` view is
   * how a per-session read stays independent of the size of the history.
   */
  barPartitionGlobs(symbol: string, tf: string, years: number[]): string[] {
    const globs: string[] = [];
    for (const year of new Set(years)) {
      const dir = join(this.symbolDir(symbol), `tf=${checkTf(tf)}`, `year=${year}`);
      if (existsSync(dir)) globs.push(join(dir, "*.parquet"));
    }
    return globs;
  }

  /** The bar sizes stored for a symbol, finest first (1m before 5m before 1h). */
  barTimeframes(symbol: string): string[] {
    const dir = this.symbolDir(symbol);
    if (!existsSync(dir)) return [];
    const ms = (tf: string): number => {
      const m = /^(\d+)(m|h|d)$/.exec(tf);
      if (!m) return Number.POSITIVE_INFINITY;
      return Number(m[1]) * (m[2] === "m" ? 60_000 : m[2] === "h" ? 3_600_000 : 86_400_000);
    };
    return readdirSync(dir)
      .filter((name) => name.startsWith("tf=") && statSync(join(dir, name)).isDirectory())
      .map((name) => name.slice(3))
      .sort((a, b) => ms(a) - ms(b));
  }

  async run(sql: string): Promise<void> {
    await this.conn.run(sql);
  }

  async all(sql: string): Promise<Record<string, unknown>[]> {
    const reader = await this.conn.runAndReadAll(sql);
    return reader.getRowObjects() as Record<string, unknown>[];
  }

  async one(sql: string): Promise<Record<string, unknown> | null> {
    const rows = await this.all(sql);
    return rows[0] ?? null;
  }

  private async ensureSchema(): Promise<void> {
    await this.run(`
      CREATE TABLE IF NOT EXISTS watermarks (
        symbol VARCHAR, tf VARCHAR, adapter VARCHAR,
        last_ts BIGINT, updated_at TIMESTAMP DEFAULT now(),
        PRIMARY KEY (symbol, tf, adapter)
      );
      CREATE TABLE IF NOT EXISTS events (
        date DATE, event VARCHAR, detail VARCHAR
      );
      CREATE TABLE IF NOT EXISTS meta (
        key VARCHAR PRIMARY KEY, value VARCHAR
      );
      CREATE TABLE IF NOT EXISTS alerts (
        id VARCHAR PRIMARY KEY, fired_at TIMESTAMP, symbol VARCHAR,
        query VARCHAR, snapshot JSON
      );
    `);
    await this.setMeta("engine_version", ENGINE_VERSION);
  }

  /** Bumped whenever the stored bars change, so derived caches know to rebuild. */
  get barsVersion(): number {
    return this.barsChanges;
  }
  private barsChanges = 0;

  async refreshBarsView(): Promise<void> {
    this.barsChanges += 1;
    if (hasParquet(this.barsDir)) {
      await this.run(`
        CREATE OR REPLACE VIEW bars AS
        SELECT symbol, tf, ts, open, high, low, close, volume, contract
        FROM read_parquet(${sqlPath(this.barsDir + "/**/*.parquet")},
                          hive_partitioning = true, union_by_name = true)
      `);
    } else {
      await this.run(`
        CREATE OR REPLACE VIEW bars AS
        SELECT CAST(NULL AS VARCHAR) AS symbol, CAST(NULL AS VARCHAR) AS tf,
               CAST(NULL AS BIGINT) AS ts, CAST(NULL AS DOUBLE) AS open,
               CAST(NULL AS DOUBLE) AS high, CAST(NULL AS DOUBLE) AS low,
               CAST(NULL AS DOUBLE) AS close, CAST(NULL AS DOUBLE) AS volume,
               CAST(NULL AS VARCHAR) AS contract
        WHERE FALSE
      `);
    }
  }

  async getWatermark(symbol: string, tf: string, adapter: string): Promise<number | null> {
    const row = await this.one(`
      SELECT last_ts FROM watermarks
      WHERE symbol = ${sqlStr(symbol)} AND tf = ${sqlStr(tf)} AND adapter = ${sqlStr(adapter)}
    `);
    return row ? asNum(row.last_ts) : null;
  }

  async setWatermark(symbol: string, tf: string, adapter: string, lastTs: number): Promise<void> {
    await this.run(`
      INSERT OR REPLACE INTO watermarks (symbol, tf, adapter, last_ts, updated_at)
      VALUES (${sqlStr(symbol)}, ${sqlStr(tf)}, ${sqlStr(adapter)}, ${sqlNum(lastTs)}, now())
    `);
  }

  async clearWatermark(symbol: string, tf: string, adapter: string): Promise<void> {
    await this.run(`
      DELETE FROM watermarks
      WHERE symbol = ${sqlStr(symbol)} AND tf = ${sqlStr(tf)} AND adapter = ${sqlStr(adapter)}
    `);
  }

  /**
   * Append bars to the parquet partitions. Rows at or below `afterTs` are
   * dropped (idempotent incremental sync); the caller owns watermarking.
   */
  async ingestBars(
    rows: BarRow[],
    afterTs: number | null,
    /** Write into this folder instead of bars/ (a rebuild's staging area). */
    targetDir: string = this.barsDir,
  ): Promise<IngestResult> {
    const fresh = (afterTs === null ? rows : rows.filter((r) => r.ts > afterTs))
      .slice()
      .sort((a, b) => a.ts - b.ts)
      .filter(
        (r, i, arr) =>
          i === 0 ||
          r.ts !== arr[i - 1]?.ts ||
          r.symbol !== arr[i - 1]?.symbol ||
          r.tf !== arr[i - 1]?.tf,
      );
    const skipped = rows.length - fresh.length;
    if (fresh.length === 0) return { inserted: 0, skipped, minTs: null, maxTs: null };

    const csvPath = join(this.tmpDir, `ingest-${randomUUID()}.csv`);
    for (const name of new Set(fresh.map((r) => r.symbol))) this.symbolDir(name);
    for (const tf of new Set(fresh.map((r) => r.tf))) checkTf(tf);
    // Text fields are quoted so a contract code can never shift the columns.
    const quote = (v: string): string => `"${v.replaceAll('"', '""')}"`;
    const lines = ["symbol,tf,ts,open,high,low,close,volume,contract"];
    for (const r of fresh) {
      lines.push(
        `${quote(r.symbol)},${r.tf},${r.ts},${r.open},${r.high},${r.low},${r.close},${r.volume},${quote(r.contract ?? "")}`,
      );
    }
    writeFileSync(csvPath, lines.join("\n"));
    try {
      await this.run(`
        COPY (
          SELECT symbol, tf, ts, open, high, low, close, volume,
                 CASE WHEN contract = '' THEN NULL ELSE contract END AS contract,
                 -- UTC year, whatever the machine's time zone (readers use getUTCFullYear)
                 year(make_timestamp(ts * 1000)) AS year
          FROM read_csv(${sqlPath(csvPath)}, header = true, columns = {
            'symbol': 'VARCHAR', 'tf': 'VARCHAR', 'ts': 'BIGINT',
            'open': 'DOUBLE', 'high': 'DOUBLE', 'low': 'DOUBLE',
            'close': 'DOUBLE', 'volume': 'DOUBLE', 'contract': 'VARCHAR'
          })
        ) TO ${sqlPath(targetDir)}
        (FORMAT PARQUET, PARTITION_BY (symbol, tf, year), APPEND)
      `);
    } finally {
      rmSync(csvPath, { force: true });
    }
    if (targetDir === this.barsDir) await this.refreshBarsView();
    const first = fresh[0];
    const last = fresh[fresh.length - 1];
    return {
      inserted: fresh.length,
      skipped,
      minTs: first ? first.ts : null,
      maxTs: last ? last.ts : null,
    };
  }

  /**
   * The symbol's folder plus its per-contract series (symbol=WIN~WINZ26):
   * everything a rebuild-on-sync source owns under bars/.
   */
  private symbolFamilyDirs(symbol: string): string[] {
    const own = this.symbolDir(symbol);
    const prefix = `symbol=${symbol}~`;
    const contracts = existsSync(this.barsDir)
      ? readdirSync(this.barsDir)
          .filter((name) => name.startsWith(prefix))
          .map((name) => this.symbolDir(name.slice("symbol=".length)))
      : [];
    return [own, ...contracts];
  }

  /** Drop every bar size of a symbol and its per-contract series. */
  async dropSymbolBars(symbol: string): Promise<void> {
    for (const dir of this.symbolFamilyDirs(symbol)) rmSync(dir, { recursive: true, force: true });
    await this.refreshBarsView();
  }

  /**
   * Rebuild a symbol's bars without ever leaving it half-written: `fill`
   * ingests into a staging folder (pass the folder to ingestBars), and only
   * when it finishes are the symbol's folders swapped for the new ones.
   * - If `fill` throws, the stored bars are untouched.
   * - If `fill` produced no bars while the symbol has some (a folder that
   *   moved or emptied, every file unreadable), the stored bars are kept
   *   and this throws: an empty source never wipes a symbol.
   * - The old folders are moved aside, the new ones moved in, and the old
   *   ones deleted last; a failed move puts the old ones back. If putting
   *   them back fails too, they stay in tmp/ (never deleted) and the error
   *   names the folder to move back by hand.
   * Staging and the set-aside folders live in tmp/, beside bars/ in the
   * data dir (renames, not copies, outside the bars view's glob so no read
   * sees a half-built series).
   */
  async rebuildSymbolBars(
    symbol: string,
    fill: (stagingDir: string) => Promise<void>,
  ): Promise<void> {
    this.symbolDir(symbol);
    const staging = join(this.tmpDir, `rebuild-${randomUUID()}`);
    const aside = join(this.tmpDir, `previous-${randomUUID()}`);
    mkdirSync(staging, { recursive: true });
    let failed = false;
    let failure: unknown;
    let keepAside = false;
    try {
      await fill(staging);
      const built = readdirSync(staging).filter(
        (name) => name === `symbol=${symbol}` || name.startsWith(`symbol=${symbol}~`),
      );
      const current = this.symbolFamilyDirs(symbol).filter((dir) => existsSync(dir));
      if (built.length === 0 && current.length > 0) {
        throw new Error(
          `the source of ${symbol} returned no bars; its stored bars were kept. Put its export files back where the config says, or, to empty the symbol on purpose, run \`edgestats bars drop ${symbol}\``,
        );
      }
      mkdirSync(aside, { recursive: true });
      const moved: string[] = [];
      const placed: string[] = [];
      try {
        for (const dir of current) {
          renameSync(dir, join(aside, basename(dir)));
          moved.push(dir);
        }
        for (const name of built) {
          const target = this.symbolDir(name.slice("symbol=".length));
          renameSync(join(staging, name), target);
          placed.push(target);
        }
      } catch (err) {
        // Undo what can be undone, each step on its own; the old bars are
        // deleted only once every one of them is back in place.
        for (const dir of placed) {
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch {
            // the rename back below then fails and keeps the old bars aside
          }
        }
        for (const dir of moved) {
          try {
            renameSync(join(aside, basename(dir)), dir);
          } catch {
            keepAside = true;
          }
        }
        if (keepAside) {
          throw new Error(
            `rebuilding ${symbol} failed (${err instanceof Error ? err.message : String(err)}) and its previous bars could not be put back: they are kept in ${aside}; move its folders back into bars/ by hand`,
            { cause: err },
          );
        }
        throw err;
      }
    } catch (err) {
      failed = true;
      failure = err;
    }
    // Leftovers in tmp/ are harmless (outside the bars view): a cleanup
    // that fails never turns a good rebuild into a failed one.
    for (const dir of keepAside ? [staging] : [staging, aside]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // left in tmp/
      }
    }
    try {
      await this.refreshBarsView();
    } catch (err) {
      // Never hide the error that got us here behind this one.
      if (!failed) throw err;
    }
    if (failed) throw failure;
  }

  /** Drop one bar size of a symbol (the `sync --full` path). */
  async dropBars(symbol: string, tf: string): Promise<void> {
    rmSync(join(this.symbolDir(symbol), `tf=${checkTf(tf)}`), { recursive: true, force: true });
    await this.refreshBarsView();
  }

  async replaceEvents(entries: { date: string; event: string; detail?: string }[]): Promise<void> {
    await this.run("DELETE FROM events");
    for (let i = 0; i < entries.length; i += 500) {
      const chunk = entries.slice(i, i + 500);
      if (chunk.length === 0) break;
      const values = chunk
        .map(
          (e) =>
            `(DATE ${sqlStr(e.date)}, ${sqlStr(e.event)}, ${e.detail ? sqlStr(e.detail) : "NULL"})`,
        )
        .join(", ");
      await this.run(`INSERT INTO events (date, event, detail) VALUES ${values}`);
    }
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.run(
      `INSERT OR REPLACE INTO meta (key, value) VALUES (${sqlStr(key)}, ${sqlStr(value)})`,
    );
  }

  async getMeta(key: string): Promise<string | null> {
    const row = await this.one(`SELECT value FROM meta WHERE key = ${sqlStr(key)}`);
    return row ? asStr(row.value) : null;
  }

  /** Deterministic receipt: same store contents ⇒ same fingerprint. */
  async fingerprint(): Promise<string> {
    const bars = await this.one("SELECT count(*) AS c, coalesce(max(ts), 0) AS m FROM bars");
    let features = { c: 0, m: "" };
    try {
      const row = await this.one(
        "SELECT count(*) AS c, coalesce(CAST(max(trade_date) AS VARCHAR), '') AS m FROM session_features",
      );
      if (row) features = { c: asInt(row.c) ?? 0, m: asStr(row.m) ?? "" };
    } catch {
      // features not derived yet
    }
    const calendarVersion = (await this.getMeta("calendar_version")) ?? "";
    const h = createHash("sha256");
    h.update(String(asInt(bars?.c) ?? 0))
      .update(":")
      .update(String(asNum(bars?.m) ?? 0))
      .update(":")
      .update(String(features.c))
      .update(":")
      .update(features.m)
      .update(":")
      .update(calendarVersion)
      .update(":")
      .update(ENGINE_VERSION);
    return h.digest("hex").slice(0, 12);
  }

  async close(): Promise<void> {
    this.conn.closeSync();
    this.instance.closeSync();
  }
}
