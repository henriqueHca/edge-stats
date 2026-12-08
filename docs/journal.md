# Trade journal

`edgestats journal` and the dashboard's **Journal** page turn your own
executions into a trading journal: every round trip with its result, the
setup you traded, what went right or wrong, and the statistics by setup,
symbol, side, weekday, hour or tag. The page is written in Portuguese; the
CLI in English.

```bash
edgestats journal import extrato.csv          # fills or a round-trip report
edgestats journal list                         # last 30 trades, with ids
edgestats journal note 23ab6c38 --setup Rompimento --tag "Seguiu o plano" --rating 4 --stop 100 --note "rompeu a máxima"
edgestats journal stats --by setup             # also: symbol, direction, weekday, hour, tag
edgestats journal config --fee WIN=0.25        # cost per contract per side not in the statement
edgestats serve                                # the Journal page: import, chart, annotate
```

Everything lives in `<dataDir>/journal/` as plain JSON (`fills.json`, one
fill per line; `notes.json`; `settings.json`). Back it up with the rest of
your store.

## Importing

The importer reads the CSVs Brazilian platforms and brokers export, and
generic English ones:

- **One row per execution**: symbol, side, quantity, price and time, e.g.
  `Ativo;C/V;Qtd;Preço;Data/Hora;Taxas`. Every fee-like column
  (`Taxas`, `Corretagem`, `Emolumentos`, `commission`, …) is summed.
- **One row per operation** (performance reports): symbol, entry and exit
  time, quantity, entry side and buy/sell (or entry/exit) prices, e.g.
  `Ativo;Abertura;Fechamento;Qtd;Lado;Preço Compra;Preço Venda`. Each row
  becomes its entry and exit fill.

Headers are matched without case or accents. Lines before the header
(account, period) are skipped. With `;` as the delimiter the decimal mark is
the comma (`128.450`, `5.432,5`); override with `--decimal`. Dates are
`dd/mm/yyyy` (use `--month-first` for US files) or ISO 8601, and a time
without an offset is read in the journal's zone (America/Sao_Paulo by
default). Rows that cannot be read are listed with their line number and
reason. Files that are not UTF-8 (Windows-1252, as Profit writes them) are
read by both the CLI and the dashboard. Picking a Profit chart export
(bars) here by mistake says so and points to the bars import.

### Profit operations report

Profit's operations report (`Ativo;Abertura;Fechamento;Tempo Operação;Qtd
Compra;Qtd Venda;Lado;Preço Compra;Preço Venda;…;Res. Operação;…;Comissões;Total`,
Windows-1252, a few preamble lines) imports as is, and is the recommended
source: it has entry and exit times. Brokerage notes (notas de corretagem)
have no times, so trades within a day cannot be ordered from them.

- Entry and exit are printed to the minute but the holding time to the
  second; when entry + `Tempo Operação` falls inside the printed exit
  minute, it becomes the exit time.
- Positions still open (no `Fechamento`) are skipped and listed.
- Each operation's `Res. Operação` is checked against the journal's
  multiplier for its symbol. When three in four operations agree and you
  have not set a multiplier, the report's is adopted and saved; a setting
  that disagrees is kept and flagged. This is how the defaults below were
  confirmed.
- Profit's report lists `Comissões` as 0 for most brokers: set your real
  per-contract cost with `edgestats journal config --fee WIN=… --fee WDO=…`
  or the page's settings.

### Profit order list

Profit's order list (`Corretora;Conta;Titular;ClOrdID;Ativo;Lado;Status;Criação;Última Atualização;Preço;Preço Stop;Qtd;Preço Médio;Qtd Executada;…;Tipo de Ordem;…;Origem`)
is the more precise source: one row per order, each fill at its real
average price and to the millisecond.

- An executed order is read at `Última Atualização`, when it filled, with
  `Qtd Executada` at `Preço Médio`. `Criação` is when it was placed: a
  bracket's stop or target is created with the entry and can fill much
  later.
- Cancelled and rejected orders have no fill; they are counted and left
  out.
- It covers the days the export covers; Profit exports it for a day or a
  whole month.
- `Conta` and `ClOrdID` identify each order across exports. An order
  exported while partially filled and again once complete counts once:
  the later export updates it in place (same trade id, so its note stays)
  and the import reports it as updated.

### Two exports of the same day

The operations report and the order list of the same day never share fill
ids (one prints rounded averages to the minute, the other each fill to the
millisecond), so importing both would count every trade twice. The two are
reconciled trade by trade, within each calendar day, and only where one
side is new in this import:

- Each export's fills are cut into trades the way the journal builds them:
  flat to flat, a reversal (one order turning a short into a long) ending
  one trade and opening the next, never across a day. The kinds rank: an
  order list (or another per-execution export) over an operations report,
  over fills imported before the journal recorded the kind.
- The same trade in both: same direction, same quantities bought and sold,
  same average prices (to the cent, or 0.002% of the price), and start and
  end within 90 seconds of each other (the report prints minutes). Trades
  pair one to one, the closest first, so a trade only one file has never
  stands in for its neighbour. The less detailed one goes: replaced in the
  journal, or left out of this import.
- A trade caught open: an export taken mid-trade holds a trade that has
  not gone flat yet. When a later export has it closed (same direction,
  same start, quantities no larger), the open part goes, whichever kind it
  came from.
- Trades that overlap in time but match neither way are both kept and
  reported as a conflict, so you can check the day; nothing is removed on
  a guess. A report trade counts as running until a minute after its
  printed exit, since it prints minutes.
- Trades only one file has are kept, so a midday order list and an
  evening report of the same day add up to the whole day.
- Exports of the same kind always merge (two accounts, or a morning and an
  afternoon file). In an order list, rows of one order (`ClOrdID`) seen
  again the same day are the same order updated (partially filled, then
  complete) and count once. A file is an order list when it has a status
  column and an executed-quantity column (`Qtd Executada`, `Filled Qty`);
  other exports' order numbers are not used, since one order can fill in
  several executions.
- A replaced trade's note moves to the trade it was paired with (a
  reversal's second trade included) when both start in the same direction;
  any other note is reported, and kept in `notes.json`, so it can be
  redone.
- In an operations report, an operation that re-enters in the minute the
  previous one left prints its entry before that exit; its entry is read
  as just after the exit, so the two stay two trades.

### Undoing an import

`edgestats journal sources` lists the files the journal's fills came from;
`edgestats journal remove <file>` (its name, its hash, or the full source as
listed) removes the fills that file brought. The dashboard's import report
has a **Desfazer esta importação** button doing the same. Fills that file
had replaced do not come back: import the other file again to get its
trades back.

Re-importing the same file adds nothing: a fill's id hashes its content and
its position among identical fills. Import overlapping statements freely.

Contract codes are grouped under their root: `WINZ25`, `WINF26`, `WIN$N`
and `WINFUT` are all `WIN`, so a trade held through a roll and the whole
history of the mini index read as one symbol. `--map FROM=TO` overrides it.

## How a trade is built

- A trade runs from flat to flat, per symbol. Adding scales in, partial
  exits scale out, and a fill that crosses zero closes the trade and opens
  the opposite one with the remainder (its fee is split by quantity).
- `avgEntry` and `avgExit` average each side; `points` is
  (avgExit − avgEntry) × direction, per contract.
- Result = direction × (exit value − entry value) × multiplier − fees,
  where fees are the statement's plus the configured cost per contract per
  side. Multipliers default to the B3 contracts (WIN 0.20, IND 1, WDO 10,
  DOL 50, BIT 0.01 per point) and to 1 elsewhere.
- The trade date comes from the store's session calendar when the symbol is
  configured (so `"exchange": "B3"` applies), otherwise the entry's local
  date.
- With bars in the store, **MAE / MFE** (most points against / in favour,
  per contract) are measured over every bar overlapping the trade: an upper
  bound at bar resolution. When the trade was executed in a dated contract
  (`WINZ26`) and the bars carry contracts, only that contract's bars count,
  so a roll week never measures a trade against the other contract. For
  B3, bring the bars from Profit with `edgestats bars import` or
  **Importar barras (Profit)** (see [data-sources.md](data-sources.md#profit--b3-bars-from-your-profit-charts));
  the import reports how many trades the bars cover and which days are
  missing. With several bar sizes imported, each trade is measured on the
  finest size that covers it, and the trade shows which one.
- The trade chart switches between 1, 5, 15, 30 and 60 minutes (and any
  other imported size) and between three windows: the trade with 40 bars
  either side, the whole session, and the week before it. A window over
  the size's bar limit shows the bars that end just after the trade, and
  says so. A size that was
  not imported is built from finer imported bars (1m → 15m), bucket by
  bucket, with imported bars preferred where both exist; a size with no
  bars at all for the trade is disabled. The x axis counts bars, not clock
  time, so nights and weekends take no room. `[` and `]` step through the
  sizes, and the last choice is remembered in the browser.
- A planned stop in points on a trade's note gives its result in **R**.

## Statistics

Net result, win rate, payoff (average win ÷ average loss), profit factor,
expectancy per trade, maximum drawdown of the cumulative result, best and
worst trade, longest win and loss streaks, average holding time and average
R, overall and per group. Open trades are counted but left out.

The win rate is an estimate like every other on this dashboard: it carries
N and a Wilson 95% interval, and it is flagged as a low sample below the
config's `minN.warn`. Fifteen trades of one setup is a wide interval; the
interval, not the percentage, says whether one setup really beats another.

## With the rest of Edge Stats

Each import also rebuilds the `TRADED` / `TRADED_WIN` / `TRADED_LOSS` day
tags ([trades.md](trades.md)) from the journal's fills on configured
symbols, so market questions can condition on the days you traded:

```bash
edgestats query "eventOccurs('TRADED_WIN') WHERE eventDay('TRADED') AND gapDir = up" --symbol WIN
```

## The API

`edgestats serve` exposes `GET /api/journal` (filters `from`, `to`,
`symbol`, `setup`, `direction`, `tag`, grouping `by`),
`GET /api/journal/trips/:id/bars` (`tf=1m|5m|15m|…`, `window=trade|day|week`),
`PUT /api/journal/trips/:id/note`, `PUT /api/journal/settings`,
`POST /api/journal/import` and `POST /api/bars/import` (Profit chart exports).

The API holds your trades, and any website open in your browser can send
requests to `127.0.0.1`, so:

- every request must be addressed to a local host name (`localhost`,
  `127.0.0.1`, `::1`) or the address `serve` listens on (`--host` or
  `serve.host`), which stops a DNS-rebinding page from reading your
  journal; when that address is a wildcard (`0.0.0.0`), i.e. you chose to
  serve your network, reads also answer on any IP address, never on a
  name;
- only a page of the same origin may read responses or write: a localhost
  name and the same port as the request (the dashboard, or the Vite dev
  server proxying to it), not another program on another localhost port;
- writes take only `application/json`, and only from this computer: the
  connection's own address must be a loopback one (`127.0.0.1`, `::1`),
  whatever the Host or Origin headers say. Serving your network shows the
  journal to other devices; importing and editing stay on this computer;
- bodies are capped before they are read: 1 MB, except a statement upload
  (20 MB of text) and a bars upload (up to 20 files of 20 MB, about 85 MB
  per upload);
- unexpected errors, and file-system errors (which carry paths), answer
  with a generic message; the details stay in the terminal running
  `edgestats serve`.
