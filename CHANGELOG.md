# Changelog

All notable changes to Edge Stats are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
uses [semantic versioning](https://semver.org/).

## Unreleased

### Security

- `edgestats serve`: every API request must be addressed to a local host
  name (stops DNS-rebinding pages from reading the journal; reads are open
  when `serve.host` is a wildcard address). CORS matches the exact host
  name (`localhost.example.com` is no longer localhost). Writes take only
  JSON from a page of the same origin (localhost name and port); request
  bodies are capped (1 MB; uploads 20 MB per statement, up to 20 bar files
  of 20 MB, about 85 MB per upload); unexpected and file-system errors no
  longer echo paths to the client. On a wildcard bind (`--host 0.0.0.0`)
  reads answer on IP addresses only, and `--host` counts like
  `serve.host`. Writes are accepted only over a loopback connection
  (`127.0.0.1`, `::1`): headers are the sender's to write, so a program on
  another machine could previously claim to be localhost when the
  dashboard was served to the network.
- Symbols name folders on disk, so config symbols are now 1-40 letters,
  digits, `.`, `_` or `-` (no path separators, nothing DuckDB would
  percent-encode); Profit exports must carry an asset code. A crafted
  export could previously write or delete bars outside the symbol's
  folder.

### Fixed

- Journal imports reconcile two kinds of export trade by trade instead of
  day by day: a midday order list and an evening operations report of the
  same day now add up instead of one dropping the other's trades. Trades
  are cut as the journal builds them (a one-order reversal is two trades)
  and paired one to one, closest first: a trade is replaced only by the
  same trade (same direction, quantities and average prices, start and end
  within 90 seconds) or, when an export caught it still open, by its
  closed version; an overlap matching neither is kept and reported as a
  conflict. A trade only one file has can no longer be taken for its
  neighbour (and lost, its note moved to the wrong trade). Matching never
  crosses a day. Notes of a replaced trade move to the trade it was paired
  with, and are written before the old fills go. An order exported
  partially filled and again complete (same `ClOrdID`, same day) counts
  once, also when another day reused its number; English order lists
  (`Filled Qty`) are recognized; order numbers of other exports are not
  used to merge executions. Fills imported before layouts were recorded
  get theirs when their file is imported again. A fill whose time cannot
  be read no longer stops an import.
- Operations reports: an operation re-entering in the minute the previous
  one left (its printed entry falls before that exit) stays its own trade
  instead of merging with it.
- Profit bars: a sync whose source now returns no bars (a mistyped
  folder) fails and keeps the stored bars, and the other symbols still
  sync (`SyncFailedError` names the ones that failed); a rebuild whose
  swap fails and whose undo fails too keeps the previous bars in `tmp/`
  and says where, instead of deleting them; an export is pruned only when a
  newer file holds every one of its bars (a shorter export arriving after
  a fuller one no longer deletes the fuller one); a single-bar export is
  refused, since its bar size cannot be read.
- Journal page: `1.000` in the stop field is refused instead of read as
  1; the trade chart shows a long trade's entry, and a trade in the last
  bar of a long window; the detail panel scrolls
  into view only when it is off screen. CLI: an empty `--fee` value is
  refused.
- Profit bars: a sync that fails half way keeps the symbol's previous bars
  (staged rebuild); each contract is also stored as its own series, so a
  trade in the less traded contract of a roll week keeps its bars and
  MAE/MFE; the bar size of a thin export no longer reads as 2 or 3
  minutes; exports covered by a newer one are pruned; the symbol's `tf`
  follows the finest size imported; a file without the contracts column
  warns. Bar years are partitioned in UTC.
- Journal trade chart: the trade window aligns to the bar size; a window
  over the bar limit shows the bars ending just after the trade (it showed
  the start of the window, often without the trade); the toolbar marks and
  steps from the size asked for while it loads; switching trades no longer
  draws a trade over the previous one's bars.
- Journal page: stop, point value and cost fields take a decimal comma
  (`87,5`), and invalid values are flagged instead of saved as blank;
  server messages are shown in Portuguese; a bars upload with every file
  refused shows the per-file report; note and tag limits are shown.
- CLI: a DuckDB lock (another process holds the store) says what to do;
  `--tz` is checked; `--mult` explains that the value must be above 0.

### Performance

- Journal round trips and excursions are cached between requests (keyed on
  the journal files, settings, calendar and bars), Profit exports are
  parsed once per file version, and the page formats numbers and dates with
  shared formatters, shows the trade table 200 rows at a time and redraws
  only the hover overlay when the pointer moves over the chart. Finished
  trades are indexed by id (a chart switch no longer scans every trade),
  a symbol's stored bar sizes are read once per bars version, and parsed
  Profit exports are held up to a million bars (a sync over a larger
  folder keeps what fits instead of evicting the files it reads next), and
  a bars upload lets the server answer between files.

### Added

- Undo a journal import: `edgestats journal sources` lists the imported
  files, `edgestats journal remove <file>` (or **Desfazer esta importação**
  on the import report, `POST /api/journal/remove`) removes the fills one
  file brought. `edgestats bars drop <symbol>` empties a symbol on purpose.

- Journal trade chart: switch the bar size (1, 5, 15, 30, 60 minutes and any
  imported size) and the window (around the trade, the whole session, the
  week), with `[` / `]` to step through sizes; the choice is remembered per
  browser. Sizes not imported are built from finer imported bars, bucket by
  bucket with imported bars preferred; sizes with no bars for a trade are
  disabled, and an unavailable remembered size falls back to the nearest.
  The chart has a bar-index axis (no gaps for nights), day separators,
  volume, a hover readout of each bar, and dotted MAE/MFE and planned-stop
  levels. `GET /api/journal/trips/:id/bars?tf=&window=`.

- Profit bars in 5 minutes (or any intraday size) alongside 1 minute: each
  size is stored as its own series, and the journal draws and measures each
  trade on the finest size covering it (trips carry `excursionTf`). Bar
  imports report what is stored per size. `Store.barTimeframes` lists a
  symbol's bar sizes; rebuild-on-sync sources drop and re-read all of them.

- Journal: Profit order lists import at each order's fill time
  (`Última Atualização`) instead of its creation time, so a bracket's stop
  or target lands when it filled; orders without a fill are counted as such.
  When a symbol-day arrives from two kinds of export, the more precise one
  (one row per execution over one row per operation) is kept instead of
  counting the day twice; fills now record their file's layout.

- `profit` adapter and `edgestats bars import`: intraday bars exported from
  Profit (Nelogica) charts, one file per contract, become a B3 symbol per
  root (WIN, WDO, BIT, …), rebuilt from `<dataDir>/imports/profit/` on each
  sync, with contracts rolled by daily volume. The Journal page has an
  **Importar barras (Profit)** upload (`POST /api/bars/import`) that reports
  which trades the bars cover. Journal excursions and trade charts use only
  bars of the contract a trade was executed in. Adapters can set
  `rebuildOnSync` to re-read their source on every sync.

- Trade journal: `edgestats journal import | list | stats | note | config`
  and a Journal dashboard page. Statement CSVs (per-execution or
  per-operation, Brazilian or English conventions) become flat-to-flat
  round trips priced with contract multipliers and costs, with MAE/MFE from
  the store's bars, notes per trade (setup, tags, rating, planned stop,
  text), R multiples, and statistics by setup, symbol, side, weekday, hour
  or tag. The win rate carries N and its Wilson 95% interval. Stored as
  JSON under `<dataDir>/journal/`; imports also refresh the trade day tags.

- B3 (Brazil) session calendar: `"exchange": "B3"` on a symbol selects
  `data/holidays/b3.json` (2010–2027, rule-generated by
  `scripts/gen-holidays.mjs`) and a built-in 09:00–18:30 America/Sao_Paulo
  `rth` window. Half-day entries may now carry a late `open` instead of, or
  alongside, an early `close` — used for B3's 13:00 Ash Wednesday open.
- Trade tags: `edgestats trades import` turns your own executed trades
  (read-only via `@luxalgo/broker-sdk`, or a broker statement CSV) into
  TRADED / TRADED_WIN / TRADED_LOSS event tags, day-assigned with the
  store's session calendars and classified by signed FIFO realized P&L.
- `eventOccurs(event)` outcome: any event calendar (macro or trade tags) as
  a rate under arbitrary conditions.
- `edge_trades` MCP tool reporting the store's trade tags.
- Session view: from any result, open the bars behind one matched session
  on a [Vela](https://github.com/LuxAlgo/Vela) chart with the query's
  levels drawn (prior high/low/close, session open, opening range, gap
  band) and a marker at the outcome time, with older/newer navigation
  across the matched sessions. Vela is lazy-loaded only when a view opens.
  Backed by `getSessionBars` in core, `GET /api/sessions/:id/bars` on
  `edgestats serve`, and the `edge_session_bars` MCP tool; each reads one
  session from its own (symbol, timeframe, year) partition, so history size
  does not affect it.
- Three free-data adapters: `lse` (London Strategic Edge vault, multi-asset
  1m history behind one free key), `dukascopy` (keyless FX/CFD history via
  the public Dukascopy tick archive and the MIT `dukascopy-node` library),
  and `hyperliquid` (keyless perp crypto tail from the public info
  endpoint), each with tests and a daily schema canary.
- Hosted derived store: a nightly workflow builds the hosted symbol list
  with the real engine and publishes derived session statistics (manifest,
  preset result envelopes, and the derived `.duckdb`) to the rolling
  `hosted-store` release. No raw vendor bars are published; see
  docs/hosted-store.md.

### Changed

- Dashboard restyled onto the LuxAlgo data-canvas design system (Geist,
  black canvas, one validated chart hue, prism accent).
- `binance` adapter: new `adapterOptions.start` (first-sync bound without
  the REST listing probe) and `archiveOnly` (never call `api.binance.com`,
  for regions it refuses with HTTP 451) — the archive CDN covers
  everything but the last ~day.

## 0.1.0 - 2026-08-26

Initial public release.

- Core engine: local DuckDB store with parquet bar partitions, calendar
  subsystem (IANA timezones, versioned holiday and half-day data,
  overnight sessions, roll-aware continuous futures), four-stage session
  feature derivation, a registry of fields, predicates, and outcomes, a
  string DSL with a typed JSON AST compiled to SQL, and a statistical
  honesty layer: N and a Wilson 95% CI on every result, minimum-sample
  guards, stability splits, recency views, distributions.
- `edgestats` CLI: init (with a zero-key synthetic demo), sync, query,
  report, presets, fields, adapters, export, calendar, freshness, serve,
  live, bench.
- Local dashboard: reports grid, per-report filter pages, a query builder
  with the live DSL string and reproducible permalinks, a Live Board, and
  a data freshness view.
- MCP server with eight read-only tools over stdio and streamable HTTP.
- Data adapters: CSV, deterministic synthetic demo, Binance, Coinbase,
  Alpaca, Databento (with a mandatory capped cost preflight), Massive
  flat files.
- Preset catalog: 42 presets across 11 categories, generated catalog page.
- Live Board: developing-session evaluation with historical conditional
  estimates, threshold alerts, five sinks, and replayable snapshots.
- Data: NYSE and CME calendars with sources and coverage horizons; OPEX,
  FOMC, CPI, and NFP event calendars compiled from official schedules.
- Maintenance machinery: CI quality gates, a zero-key demo smoke, a
  performance benchmark gate, daily adapter canaries, calendar freshness
  checks, Library citation parity checks, and generated-file drift checks.
