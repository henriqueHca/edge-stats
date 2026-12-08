/*
  '/journal': the trade journal. Import a statement, see every round trip
  with its result, write down the setup, tags, rating, planned stop and
  notes, and read the statistics back by setup, symbol, side, weekday,
  hour or tag. The win rate is an estimate like any other on this
  dashboard, so it renders with N and its 95% interval.

  The journal is written in Portuguese: it is the trader's own notebook.
*/
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Star, Upload, X } from "lucide-react";
import type {
  JournalGroupBy,
  BarsImportResult,
  JournalImportResult,
  JournalQuery,
  JournalSettings,
  JournalSummary,
  JournalTrip,
  TripBarsResult,
  TripNote,
} from "../lib/api";
import { ApiError, api } from "../lib/api";
import { useAsync } from "../lib/hooks";
import { cn } from "../lib/utils";
import { Estimate, EstimateInline } from "../components/estimate";
import {
  DailyBars,
  EquityChart,
  TradeChart,
  dateFormat,
  fmtMoney,
  fmtPrice,
  moneyTone,
  tfLabel,
} from "../components/journal-charts";
import {
  Badge,
  Button,
  EmptyState,
  ErrorNote,
  Labeled,
  NativeSelect,
  Panel,
  PanelHeader,
  SectionLabel,
  Skeleton,
  TextInput,
  inputClass,
  tableHeadClass,
} from "../components/ui";

const GROUPS: { id: JournalGroupBy; label: string }[] = [
  { id: "setup", label: "Setup" },
  { id: "symbol", label: "Ativo" },
  { id: "direction", label: "Lado" },
  { id: "weekday", label: "Dia da semana" },
  { id: "hour", label: "Hora da entrada" },
  { id: "tag", label: "Tag" },
];

/** Same string as NO_SETUP in core (journal/trips.ts); the web build takes only types from core. */
const NO_SETUP = "(sem setup)";

/*
  Upload limits, as the server enforces them (cli/src/commands/serve.ts):
  20 bar files of up to 20 MB each, and one request of at most 120 MB.
  Files travel as base64 (4 bytes for every 3) inside JSON, so 120 MB of
  request holds about 90 MB of files; 85 leaves room for the JSON around
  them. A statement travels as text, at most 20 million characters.
*/
const BARS_FILE_MAX_MB = 20;
const BARS_MAX_FILES = 20;
const BARS_TOTAL_MAX_MB = 85;
const STATEMENT_MAX_MB = 20;

/** Trades the table shows at first; more on request. */
const TABLE_PAGE = 200;

/*
  The server answers in English (the rest of the dashboard and the CLI are
  English); the journal is Portuguese, so the messages a trader can run
  into are translated here. Anything not listed shows as sent.
*/
const FIELD_PT: [RegExp, string][] = [
  [/^notes$/, "as observações passam do limite de 10 000 caracteres"],
  [/^tags(\.\d+)?$/, "são no máximo 30 tags, de até 60 caracteres cada"],
  [/^setup$/, "o setup tem no máximo 80 caracteres"],
  [/^stopPoints$/, "o stop precisa ser um número maior que zero"],
  [/^rating$/, "a nota vai de 1 a 5"],
  [/^contracts\.([^.]+)\.multiplier$/, "o valor do ponto de $1 precisa ser maior que zero"],
  [/^contracts\.([^.]+)\.feePerContract$/, "o custo por contrato de $1 não pode ser negativo"],
  [/^csv$/, `o extrato passa de ${STATEMENT_MAX_MB} MB; exporte um período menor`],
  [/^files$/, `são no máximo ${BARS_MAX_FILES} arquivos por vez`],
  [/^files\.\d+\.base64$/, `cada arquivo de candles tem no máximo ${BARS_FILE_MAX_MB} MB`],
];

const MESSAGE_PT: [RegExp, string | ((...m: string[]) => string)][] = [
  [
    /request too large \(over (\d+) MB\)/,
    (_, mb) => `envio grande demais (acima de ${mb} MB); mande menos arquivos ou um período menor`,
  ],
  [
    /invalid request body: ([^:]+): .*/,
    (_, path = "") => {
      for (const [re, pt] of FIELD_PT) if (re.test(path)) return path.replace(re, pt);
      return `dado inválido no campo ${path}`;
    },
  ],
  [/invalid request body.*/, "dados inválidos no pedido"],
  [
    /this is a Profit chart export \(bars\).*/,
    "este arquivo é uma exportação de gráfico do Profit (candles), não um extrato: use o botão Importar barras (Profit)",
  ],
  [
    /no header found.*/,
    "não encontrei o cabeçalho: um arquivo de execuções precisa das colunas ativo, lado, quantidade e preço (ex.: Ativo; C/V; Qtd; Preço; Data/Hora); um de operações, de ativo, abertura, fechamento, quantidade e preços de compra e venda",
  ],
  [
    /'(.*)' is not an asset code Profit exports.*\(line (\d+)\)/,
    (_, code, line) =>
      `'${code}' não é um código de ativo do Profit (letras e números, como WINZ26, WIN$N ou PETR4), linha ${line}`,
  ],
  [
    /one Profit export holds one asset: found (\S+) and (\S+) \(line (\d+)\)/,
    (_, a, b, line) =>
      `cada exportação do Profit tem um ativo só: achei ${a} e ${b} (linha ${line})`,
  ],
  [
    /this export has no time column \(daily bars\).*/,
    "esta exportação não tem horário (candles diários): exporte o gráfico em 1, 5, 15 ou 60 minutos",
  ],
  [
    /this export has (\d+) bar\(s\) and no two within 4 hours.*/,
    (_, n) =>
      `esta exportação tem ${n} candle(s) e nenhum par próximo, então o tamanho do candle não pode ser lido: exporte um trecho maior do gráfico intradiário`,
  ],
  [
    /the source of (\S+) returned no bars.*/,
    (_, sym) =>
      `nenhum candle de ${sym} foi lido (a pasta das exportações mudou ou está vazia?); os candles que já estavam guardados foram mantidos. Para esvaziar o símbolo de propósito, rode edgestats bars drop ${sym}`,
  ],
  [
    /not a Profit chart export.*/,
    "não parece uma exportação de gráfico do Profit: as linhas deveriam ser como WINZ26;01/12/2026;18:24:00;175120,00;…",
  ],
  [
    /(\d+) bar\(s\) have no contracts column.*/,
    (_, n) =>
      `${n} candle(s) sem a coluna de contratos (a 9ª): o volume conta como 0, o que pesa quando dois contratos disputam o dia da rolagem`,
  ],
  [
    /(\S+) is already configured on the '(.*)' adapter.*/,
    (_, sym, adapter) =>
      `${sym} já está configurado com outra fonte de dados (${adapter}); o arquivo foi guardado, mas não foi usado`,
  ],
  [/no bars imported/, "nenhum candle importado"],
  [
    /unexpected error on the server.*/,
    "erro inesperado no servidor; os detalhes estão no terminal onde o edgestats serve está rodando",
  ],
  [/request failed with HTTP (\d+)/, (_, code) => `o servidor respondeu com erro HTTP ${code}`],
  [
    /no trade with this id/,
    "este trade não existe mais (o diário foi reimportado?); recarregue a página",
  ],
  [/unknown time zone '(.*)'/, (_, tz) => `fuso horário desconhecido: '${tz}'`],
  [
    /the API only answers on a local host name|API writes are only accepted from the dashboard served here.*/,
    "o diário só aceita pedidos do próprio painel, aberto em localhost",
  ],
  [
    /API writes are only accepted from this computer.*/,
    "importar e editar só funciona no computador onde o edgestats serve roda: abra o painel em http://localhost",
  ],
  [
    /the server could not read or write a file.*/,
    "o servidor não conseguiu ler ou gravar um arquivo; os detalhes estão no terminal onde o edgestats serve está rodando",
  ],
  [
    /no imported file '(.*)' in the journal.*/,
    (_, name) => `o arquivo '${name}' não está mais no diário (a importação já foi desfeita?)`,
  ],
  [/API writes take application\/json/, "pedido em formato inesperado; recarregue a página"],
  [
    /Failed to fetch|NetworkError|Load failed/,
    "sem conexão com o servidor: o edgestats serve está rodando?",
  ],
];

/** A server or browser message in Portuguese, when it is one the journal knows. */
export function ptMessage(message: string): string {
  for (const [re, pt] of MESSAGE_PT) {
    if (re.test(message)) {
      return typeof pt === "string"
        ? message.replace(re, pt)
        : message.replace(re, (...m: unknown[]) => pt(...(m.map(String) as string[])));
    }
  }
  return message;
}

function JErrorNote({ error, compact }: { error: Error; compact?: boolean }) {
  return <ErrorNote error={error} compact={compact ?? false} translate={ptMessage} />;
}

/**
 * A decimal number typed the Brazilian way or the other: 87,5 and 87.5
 * both read as 87.5. A dot before groups of exactly three digits (1.000,
 * 10.000) is refused rather than guessed: a Brazilian means a thousand,
 * the other way one. Null when the text is not a number.
 */
function parseDecimal(text: string): number | null {
  const t = text.trim();
  if (!/^(\d+([.,]\d*)?|[.,]\d+)$/.test(t)) return null;
  if (/^\d{1,3}(\.\d{3})+$/.test(t)) return null;
  const n = Number(t.replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function showDecimal(n: number | undefined): string {
  return n === undefined ? "" : String(n).replace(".", ",");
}

/**
 * A number field that takes a decimal comma (type="number" refuses one in
 * most browsers and reads it as empty). The text stays as typed; the value
 * goes out when it is valid: `undefined` for empty, `null` for invalid.
 */
function DecimalInput({
  value,
  onChange,
  valid,
  invalidText,
  className,
  ...rest
}: {
  value: number | undefined;
  onChange: (n: number | undefined | null) => void;
  /** The rule a number must meet (e.g. > 0). */
  valid: (n: number) => boolean;
  invalidText: string;
  className?: string;
  placeholder?: string;
  "aria-label"?: string;
}) {
  const [text, setText] = useState(showDecimal(value));
  // What this field last sent (invalid text sends nothing usable, read as
  // undefined): a value that differs came from outside (another trade, a
  // reload) and replaces the text; the field's own echo never does.
  const sent = useRef<number | undefined>(value);
  useEffect(() => {
    if (value !== sent.current) {
      sent.current = value;
      setText(showDecimal(value));
    }
  }, [value]);
  const n = text.trim() === "" ? undefined : parseDecimal(text);
  const bad = n === null || (n !== undefined && !valid(n));
  return (
    <input
      {...rest}
      inputMode="decimal"
      className={cn(inputClass, bad && "border-destructive/60", className)}
      aria-invalid={bad}
      title={bad ? invalidText : undefined}
      value={text}
      onChange={(e) => {
        const next = e.target.value;
        setText(next);
        const v = next.trim() === "" ? undefined : parseDecimal(next);
        const out = v === null || (v !== undefined && !valid(v)) ? null : v;
        sent.current = out ?? undefined;
        onChange(out);
      }}
    />
  );
}

/** The importer's skip reasons (fixed strings in core), for the Portuguese page. */
const SKIP_REASONS_PT: Record<string, string> = {
  "position still open (no exit time)": "posição ainda aberta",
  "no symbol (summary or blank row)": "linha de total ou em branco",
  "no executed quantity": "sem quantidade executada",
  "order not executed": "ordem não executada",
  "no quantity": "sem quantidade",
  "no valid price": "sem preço válido",
  "entry or exit time not recognized": "horário de entrada ou saída não reconhecido",
  "entry side (C/V) missing: cannot tell a long from a short": "sem o lado (C/V) da entrada",
  "entry or exit price missing (position still open?)": "sem preço de entrada ou saída",
};

const numberFormats = new Map<number, Intl.NumberFormat>();

function fmtNumber(x: number | null, digits = 2): string {
  if (x === null) return "—";
  let f = numberFormats.get(digits);
  if (!f) {
    f = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: digits });
    numberFormats.set(digits, f);
  }
  return f.format(x);
}

function fmtDuration(min: number | null): string {
  if (min === null) return "—";
  if (min < 1) return `${Math.round(min * 60)}s`;
  if (min < 60) return `${Math.round(min)} min`;
  return `${Math.floor(min / 60)}h${String(Math.round(min % 60)).padStart(2, "0")}`;
}

function clock(iso: string | null, tz: string): string {
  if (iso === null) return "aberto";
  return dateFormat("pt-BR", tz, { hour: "2-digit", minute: "2-digit", hour12: false }).format(
    new Date(iso),
  );
}

function fmtDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

/* ---------------------------------------------------------------- import */

function ImportButton({
  onStart,
  onDone,
}: {
  onStart: () => void;
  onDone: (r: JournalImportResult) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const pick = async (file: File) => {
    setBusy(true);
    setError(null);
    onStart();
    try {
      if (file.size > STATEMENT_MAX_MB * 1_000_000) {
        throw new Error(
          `o extrato tem ${Math.ceil(file.size / 1_000_000)} MB; o limite é ${STATEMENT_MAX_MB} MB: exporte um período menor`,
        );
      }
      // Statements from Brazilian platforms are often Windows-1252, not UTF-8.
      const buf = await file.arrayBuffer();
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
      } catch {
        text = new TextDecoder("windows-1252").decode(buf);
      }
      onDone(await api.journalImport({ csv: text, filename: file.name }));
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };
  return (
    <div className="flex flex-col items-end gap-2">
      <input
        ref={input}
        type="file"
        accept=".csv,.txt,text/csv"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void pick(file);
        }}
      />
      <Button variant="primary" disabled={busy} onClick={() => input.current?.click()}>
        <Upload className="size-3.5" aria-hidden="true" />
        {busy ? "importando…" : "Importar extrato (CSV)"}
      </Button>
      {error ? <JErrorNote error={error} compact /> : null}
    </div>
  );
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** Every file refused: the server sends the full report with the error. */
function barsReportOf(e: unknown): BarsImportResult | null {
  if (!(e instanceof ApiError) || e.status !== 400) return null;
  const body = e.body as Partial<BarsImportResult> | null;
  return body && Array.isArray(body.errors) && Array.isArray(body.files)
    ? (body as BarsImportResult)
    : null;
}

function BarsImportButton({
  onStart,
  onDone,
}: {
  onStart: () => void;
  onDone: (r: BarsImportResult) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const pick = async (list: FileList) => {
    setBusy(true);
    setError(null);
    onStart();
    try {
      const all = [...list];
      if (all.length > BARS_MAX_FILES) {
        throw new Error(
          `${all.length} arquivos: o limite é ${BARS_MAX_FILES} por vez; importe em partes`,
        );
      }
      const big = all.find((f) => f.size > BARS_FILE_MAX_MB * 1_000_000);
      if (big) {
        throw new Error(
          `${big.name} tem ${Math.ceil(big.size / 1_000_000)} MB; o limite é ${BARS_FILE_MAX_MB} MB por arquivo: exporte um período menor`,
        );
      }
      const total = all.reduce((sum, f) => sum + f.size, 0);
      if (total > BARS_TOTAL_MAX_MB * 1_000_000) {
        throw new Error(
          `os arquivos somam ${Math.ceil(total / 1_000_000)} MB; o limite é ${BARS_TOTAL_MAX_MB} MB por vez: importe em partes`,
        );
      }
      const files = await Promise.all(
        all.map(async (f) => ({ name: f.name, base64: toBase64(await f.arrayBuffer()) })),
      );
      onDone(await api.barsImport(files));
    } catch (e) {
      const report = barsReportOf(e);
      if (report) onDone(report);
      else setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };
  return (
    <div className="flex flex-col items-end gap-2">
      <input
        ref={input}
        type="file"
        multiple
        accept=".csv,.txt,text/csv"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) void pick(e.target.files);
        }}
      />
      <Button
        disabled={busy}
        onClick={() => input.current?.click()}
        title="Arquivos do Profit: gráfico de 1, 5, 15 ou 60 minutos → Exportar dados, um arquivo por contrato"
      >
        <Upload className="size-3.5" aria-hidden="true" />
        {busy ? "importando barras…" : "Importar barras (Profit)"}
      </Button>
      {error ? <JErrorNote error={error} compact /> : null}
    </div>
  );
}

function BarsImportReport({ result, onClose }: { result: BarsImportResult; onClose: () => void }) {
  return (
    <Panel className="mt-6 p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1 text-sm">
          {result.files.map((f) => (
            <div key={`${f.contract}-${f.name}`}>
              <span className="font-medium">{f.contract}</span>
              <span className="text-muted-foreground">
                {" "}
                · {f.bars.toLocaleString("pt-BR")} barras de {f.tfMinutes} min ·{" "}
                {fmtDate(f.from ?? "")} a {fmtDate(f.to ?? "")}
                {f.added ? "" : " · já importado antes"}
                {f.superseded > 0
                  ? ` · substitui ${f.superseded} exportação(ões) anterior(es) do mesmo período`
                  : ""}
              </span>
              {(f.warnings ?? []).map((w) => (
                <div key={w} className="text-xs text-warning">
                  {ptMessage(w)}
                </div>
              ))}
            </div>
          ))}
          {result.files.length === 0 ? (
            <div className="font-medium text-destructive">Nenhum arquivo foi importado.</div>
          ) : null}
          {result.errors.map((e) => (
            <div key={e.name} className="text-xs text-warning">
              {e.name}: {ptMessage(e.error)}
            </div>
          ))}
          {result.symbols
            .filter((s) => s.conflict)
            .map((s) => (
              <div key={s.symbol} className="text-xs text-warning">
                {ptMessage(s.conflict ?? "")}
              </div>
            ))}
          {result.symbols
            .filter((s) => s.syncError !== undefined)
            .map((s) => (
              <div key={`e-${s.symbol}`} className="text-xs text-warning">
                {s.symbol}: {ptMessage(s.syncError ?? "")}
              </div>
            ))}
          {result.symbols
            .filter((s) => !s.conflict && s.timeframes.length > 0)
            .map((s) => (
              <div key={`s-${s.symbol}`} className="stat font-mono text-[11px] text-faint">
                {s.symbol} guardado:{" "}
                {s.timeframes
                  .map(
                    (t) =>
                      `${tfLabel(t.tf)} de ${fmtDate(t.from ?? "")} a ${fmtDate(t.to ?? "")} (${t.bars.toLocaleString("pt-BR")} candles)`,
                  )
                  .join(" · ")}
              </div>
            ))}
          {result.coverage.map((c) => (
            <div
              key={c.symbol}
              className={cn(
                "text-xs",
                c.missingDays.length > 0 ? "text-warning" : "text-muted-foreground",
              )}
            >
              {c.symbol}: {c.withBars} de {c.trades} trades com barras
              {c.missingDays.length > 0
                ? ` · faltam os dias ${c.missingDays.map(fmtDate).join(", ")} (exporte de novo cobrindo esses dias)`
                : ""}
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-faint hover:text-foreground"
          aria-label="fechar"
        >
          <X className="size-4" />
        </button>
      </div>
    </Panel>
  );
}

/**
 * Undo an import: the fills this file brought go. What it had replaced does
 * not come back (the other file has to be imported again), which the
 * confirmation says.
 */
function UndoImport({ source, onUndone }: { source: string; onUndone: () => void }) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [error, setError] = useState<Error | null>(null);
  const [removed, setRemoved] = useState(0);
  if (state === "done") {
    return (
      <div className="mt-3 text-xs text-muted-foreground">
        Importação desfeita: {removed} execução(ões) deste arquivo removidas. Se ele tinha
        substituído trades de outro arquivo, importe aquele arquivo de novo.
      </div>
    );
  }
  return (
    <div className="mt-3">
      <Button
        disabled={state === "busy"}
        onClick={() => {
          if (
            !window.confirm(
              "Remover do diário as execuções que este arquivo trouxe? O que ele substituiu não volta: importe o outro arquivo de novo depois.",
            )
          )
            return;
          setState("busy");
          setError(null);
          api
            .journalRemove(source)
            .then((r) => {
              setRemoved(r.removed);
              setState("done");
              onUndone();
            })
            .catch((err: unknown) => {
              setError(err instanceof Error ? err : new Error(String(err)));
              setState("idle");
            });
        }}
      >
        {state === "busy" ? "Desfazendo…" : "Desfazer esta importação"}
      </Button>
      {error ? <JErrorNote error={error} compact /> : null}
    </div>
  );
}

function ImportReport({
  result,
  onClose,
  onUndone,
}: {
  result: JournalImportResult;
  onClose: () => void;
  onUndone: () => void;
}) {
  return (
    <Panel className="mt-6 p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="text-sm">
          <span className="font-medium">{result.added} execuções novas importadas</span>
          <span className="text-muted-foreground">
            {" "}
            · {result.duplicates} já estavam no diário
            {result.updated > 0
              ? ` · ${result.updated} ordem(ns) atualizada(s) (estavam parcialmente executadas)`
              : ""}{" "}
            · {result.total} no total ·{" "}
            {result.layout === "fills" ? "uma linha por execução" : "uma linha por operação"}
          </span>
          {result.added + result.duplicates + result.updated === 0 && result.kept.length === 0 ? (
            <div className="mt-2 text-xs text-warning">
              Nenhuma execução foi lida deste arquivo. Confira se é o extrato certo e as linhas
              ignoradas abaixo.
            </div>
          ) : null}
          <div className="stat mt-1.5 font-mono text-[11px] text-faint">
            colunas lidas:{" "}
            {Object.entries(result.columns)
              .map(([k, v]) => `${k} = "${v}"`)
              .join(" · ")}
          </div>
          {result.multipliers.length > 0 ? (
            <div className="mt-2 space-y-0.5 text-xs">
              {result.multipliers.map((m) => (
                <div
                  key={m.symbol}
                  className={m.status === "ok" ? "text-muted-foreground" : "text-warning"}
                >
                  {m.symbol}:{" "}
                  {m.status === "ok"
                    ? `R$ ${fmtNumber(m.configured, 4)} por ponto confere com o resultado do relatório (${m.rows} operações)`
                    : m.status === "adopted"
                      ? `o relatório usa R$ ${fmtNumber(m.implied, 4)} por ponto (o padrão era ${fmtNumber(m.configured, 4)}); valor salvo na configuração`
                      : m.status === "mismatch"
                        ? `o relatório indica R$ ${fmtNumber(m.implied, 4)} por ponto, mas sua configuração diz ${fmtNumber(m.configured, 4)}; mantive a sua`
                        : "os resultados do relatório não indicam um valor de ponto único; confira a configuração"}
                </div>
              ))}
            </div>
          ) : null}
          {result.replaced.map((r) => (
            <div
              key={`r-${r.symbol}-${r.date}`}
              className={cn(
                "mt-2 text-xs",
                r.notesLost > 0 ? "text-warning" : "text-muted-foreground",
              )}
            >
              {r.symbol} em {fmtDate(r.date)}: {r.removed} execuções importadas antes (de um arquivo
              menos detalhado, ou de um trade que ainda estava aberto na exportação) deram lugar
              {r.added > 0
                ? ` às ${r.added} deste arquivo, que cobrem os mesmos trades`
                : " aos trades deste arquivo"}
              {r.notesMoved > 0 ? `; ${r.notesMoved} anotação(ões) foram junto` : ""}
              {r.notesLost > 0
                ? `; ${r.notesLost} anotação(ões) não acharam o trade correspondente e precisam ser refeitas`
                : ""}
              .
            </div>
          ))}
          {result.kept.map((k) => (
            <div key={`k-${k.symbol}-${k.date}`} className="mt-2 text-xs text-muted-foreground">
              {k.symbol} em {fmtDate(k.date)}: esses trades já estão no diário, vindos de um arquivo
              mais detalhado ou mais completo; deixei de fora as {k.skipped} execuções deste arquivo
              para não contar em dobro.
            </div>
          ))}
          {(result.conflicts ?? []).map((c) => (
            <div key={`c-${c.symbol}-${c.date}`} className="mt-2 text-xs text-warning">
              {c.symbol} em {fmtDate(c.date)}: {c.trades} trade(s) deste arquivo se sobrepõem no
              tempo a trades de outro tipo de exportação, mas não batem (lado, quantidade, preço ou
              horário diferentes). Mantive os dois: confira se o dia não está contando um trade em
              dobro e, se estiver, desfaça esta importação.
            </div>
          ))}
          {result.skipped.some((s) => s.reason === "order not executed") ? (
            <div className="mt-2 text-xs text-muted-foreground">
              {result.skipped.filter((s) => s.reason === "order not executed").length} ordens sem
              execução (canceladas ou rejeitadas) ficaram de fora.
            </div>
          ) : null}
          {result.skipped.some((s) => s.reason !== "order not executed") ? (
            <div className="mt-2 text-xs text-warning">
              {result.skipped.filter((s) => s.reason !== "order not executed").length} linha(s)
              ignorada(s):{" "}
              {result.skipped
                .filter((s) => s.reason !== "order not executed")
                .slice(0, 5)
                .map((s) => `linha ${s.line} (${SKIP_REASONS_PT[s.reason] ?? s.reason})`)
                .join("; ")}
              {result.skipped.filter((s) => s.reason !== "order not executed").length > 5
                ? "; …"
                : ""}
            </div>
          ) : null}
          {result.added + result.updated > 0 && result.source ? (
            <UndoImport source={result.source} onUndone={onUndone} />
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-faint hover:text-foreground"
          aria-label="fechar"
        >
          <X className="size-4" />
        </button>
      </div>
    </Panel>
  );
}

/* --------------------------------------------------------------- summary */

function Kpi({
  label,
  value,
  tone,
  sub,
}: {
  label: string;
  value: string;
  tone?: string;
  sub?: string;
}) {
  return (
    <Panel className="p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("stat mt-1.5 text-xl font-medium tracking-tight", tone)}>{value}</div>
      {sub ? <div className="stat mt-1 font-mono text-[11px] text-faint">{sub}</div> : null}
    </Panel>
  );
}

function SummaryGrid({ s }: { s: JournalSummary }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <Panel accent="prism" className="p-4 sm:col-span-2 lg:col-span-1 lg:row-span-2">
        <div className="text-xs text-muted-foreground">Resultado líquido</div>
        <div className={cn("stat mt-1.5 text-4xl font-medium tracking-tight", moneyTone(s.net))}>
          {fmtMoney(s.net, true)}
        </div>
        <div className="stat mt-2 font-mono text-[11px] text-faint">
          {fmtNumber(s.pointsTotal, 1)} pontos · taxas {fmtMoney(s.fees)}
        </div>
        <div className="mt-5">
          <Estimate
            size="sm"
            label="Taxa de acerto"
            facts={{
              estimate: s.winRate?.estimate ?? null,
              ci95: s.winRate?.ci95 ?? null,
              n: s.trades,
              lowSample: s.winRate?.lowSample ?? false,
            }}
          />
        </div>
      </Panel>
      <Kpi
        label="Trades"
        value={String(s.trades)}
        sub={`${s.wins} ganhos · ${s.losses} perdas · ${s.breakeven} zero${s.open > 0 ? ` · ${s.open} aberto(s)` : ""}`}
      />
      <Kpi
        label="Payoff (ganho médio ÷ perda média)"
        value={fmtNumber(s.payoff)}
        sub={`${fmtMoney(s.avgWin)} / ${fmtMoney(s.avgLoss)}`}
      />
      <Kpi
        label="Fator de lucro"
        value={fmtNumber(s.profitFactor)}
        sub={`${fmtMoney(s.grossProfit)} ÷ ${fmtMoney(Math.abs(s.grossLoss))}`}
      />
      <Kpi
        label="Expectativa por trade"
        value={fmtMoney(s.expectancy, true)}
        tone={moneyTone(s.expectancy)}
        sub={
          s.avgR !== null
            ? `R médio ${fmtNumber(s.avgR)} (${s.rTrades} com stop)`
            : "anote o stop para ver em R"
        }
      />
      <Kpi
        label="Drawdown máximo"
        value={fmtMoney(-s.maxDrawdown)}
        tone={s.maxDrawdown > 0 ? "text-destructive" : undefined}
        sub={`melhor ${fmtMoney(s.best, true)} · pior ${fmtMoney(s.worst, true)}`}
      />
      <Kpi
        label="Sequências máximas"
        value={`${s.maxConsecutiveWins}G / ${s.maxConsecutiveLosses}P`}
        sub={`tempo médio ${fmtDuration(s.avgDurationMin)}`}
      />
    </div>
  );
}

/* ------------------------------------------------------------- trade note */

/** The server's caps on a note (core/src/journal/journal.ts tripNoteSchema). */
const NOTES_MAX = 10_000;
const TAG_MAX = 60;
const TAGS_MAX = 30;

function TagChips({
  options,
  value,
  onChange,
}: {
  options: string[];
  value: string[];
  onChange: (v: string[]) => void;
}) {
  const [custom, setCustom] = useState("");
  const all = [...new Set([...options, ...value])];
  const toggle = (t: string) =>
    onChange(value.includes(t) ? value.filter((x) => x !== t) : [...value, t]);
  return (
    <div>
      <div className="flex flex-wrap gap-1.5">
        {all.map((t) => {
          const on = value.includes(t);
          return (
            <button
              key={t}
              type="button"
              aria-pressed={on}
              onClick={() => toggle(t)}
              className={cn(
                "rounded-full border px-2.5 py-1 text-[12px] transition-colors",
                on
                  ? "border-chart-1/40 bg-chart-1/15 text-foreground"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {on ? "✓ " : ""}
              {t}
            </button>
          );
        })}
      </div>
      <form
        className="mt-2 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const t = custom.trim();
          if (t !== "" && !value.includes(t) && value.length < TAGS_MAX) onChange([...value, t]);
          setCustom("");
        }}
      >
        <input
          className={cn(inputClass, "max-w-56")}
          placeholder={value.length >= TAGS_MAX ? `limite de ${TAGS_MAX} tags` : "nova tag…"}
          disabled={value.length >= TAGS_MAX}
          maxLength={TAG_MAX}
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
        />
      </form>
    </div>
  );
}

function Rating({
  value,
  onChange,
}: {
  value: number | undefined;
  onChange: (v: number | undefined) => void;
}) {
  return (
    <div className="flex items-center gap-1" role="radiogroup" aria-label="nota da execução">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={value === n}
          aria-label={`${n} de 5`}
          onClick={() => onChange(value === n ? undefined : n)}
          className="p-0.5"
        >
          <Star
            className={cn(
              "size-4",
              value !== undefined && n <= value ? "fill-warning text-warning" : "text-faint",
            )}
          />
        </button>
      ))}
      <span className="ml-2 text-xs text-faint">
        {value === undefined ? "sem nota" : `${value}/5`}
      </span>
    </div>
  );
}

function TripEditor({
  trip,
  settings,
  onSaved,
}: {
  trip: JournalTrip;
  settings: JournalSettings;
  onSaved: () => void;
}) {
  const [note, setNote] = useState<TripNote>(trip.note ?? {});
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState<Error | null>(null);
  const [stopInvalid, setStopInvalid] = useState(false);
  useEffect(() => {
    setNote(trip.note ?? {});
    setState("idle");
    setError(null);
    setStopInvalid(false);
  }, [trip.id]);
  const update = (patch: Partial<TripNote>) => {
    setNote((n) => ({ ...n, ...patch }));
    setState("idle");
  };
  const save = async () => {
    setState("saving");
    setError(null);
    try {
      const { updatedAt: _ignored, ...body } = note;
      await api.saveTripNote(trip.id, body);
      setState("saved");
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setState("idle");
    }
  };
  const r = trip.points !== null && note.stopPoints ? trip.points / note.stopPoints : null;
  return (
    <div className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <Labeled label="Setup">
          <input
            className={inputClass}
            list="journal-setups"
            value={note.setup ?? ""}
            placeholder="Rompimento, Consolidação…"
            onChange={(e) => update({ setup: e.target.value })}
          />
          <datalist id="journal-setups">
            {settings.setups.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </Labeled>
        <Labeled label="Stop planejado (pontos)">
          <DecimalInput
            value={note.stopPoints}
            placeholder="ex.: 100 ou 87,5"
            valid={(n) => n > 0}
            invalidText="o stop é um número maior que zero, sem ponto de milhar (10000, não 10.000) e com vírgula nos decimais"
            onChange={(n) => {
              setStopInvalid(n === null);
              update({ stopPoints: n ?? undefined });
            }}
          />
        </Labeled>
        <Labeled label="Resultado em R">
          <div className={cn("stat flex h-8 items-center font-mono text-sm", moneyTone(r))}>
            {r === null ? "—" : `${r > 0 ? "+" : ""}${fmtNumber(r)} R`}
          </div>
        </Labeled>
      </div>
      <Labeled label="Execução">
        <Rating value={note.rating} onChange={(rating) => update({ rating })} />
      </Labeled>
      <Labeled label="Tags (o que aconteceu)">
        <TagChips
          options={settings.tags}
          value={note.tags ?? []}
          onChange={(tags) => update({ tags })}
        />
      </Labeled>
      <Labeled label="Observações">
        <textarea
          className={cn(inputClass, "h-28 py-2 leading-relaxed")}
          value={note.notes ?? ""}
          maxLength={NOTES_MAX}
          placeholder="Por que entrou, o que viu no gráfico, como se sentiu, o que faria diferente…"
          onChange={(e) => update({ notes: e.target.value })}
        />
        {(note.notes?.length ?? 0) > NOTES_MAX * 0.9 ? (
          <div className="mt-1 text-[11px] text-faint">
            {(note.notes?.length ?? 0).toLocaleString("pt-BR")} de{" "}
            {NOTES_MAX.toLocaleString("pt-BR")} caracteres
          </div>
        ) : null}
      </Labeled>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="primary"
          disabled={state === "saving" || stopInvalid}
          onClick={() => void save()}
        >
          {state === "saving" ? "salvando…" : "Salvar anotação"}
        </Button>
        {state === "saved" ? <span className="text-xs text-success">✓ salvo</span> : null}
        {stopInvalid ? (
          <span className="text-xs text-warning">
            corrija o stop: um número maior que zero, sem ponto de milhar (ex.: 100, 87,5 ou 10000)
          </span>
        ) : null}
        {error ? <JErrorNote error={error} compact /> : null}
      </div>
    </div>
  );
}

type ChartWindow = "trade" | "day" | "week";

const TF_PREF = "edgestats.journal.chartTf";
const WINDOW_PREF = "edgestats.journal.chartWindow";

/** Per-viewer chart preferences; storage can be missing or blocked. */
function readPref(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePref(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // preference only
  }
}

const WINDOW_LABELS: Record<ChartWindow, string> = {
  trade: "Trade",
  day: "Dia",
  week: "Semana",
};

/**
 * Bar size and window for the trade chart. A size imported as such is
 * plain; one built from finer candles says so; one with no candles for
 * this trade is disabled with the reason. `[` and `]` step through the
 * sizes that have candles.
 */
function ChartToolbar({
  data,
  tf,
  chartWindow,
  onTf,
  onWindow,
}: {
  data: TripBarsResult | null;
  tf: string | null;
  chartWindow: ChartWindow;
  onTf: (tf: string) => void;
  onWindow: (w: ChartWindow) => void;
}) {
  const options = data?.timeframes ?? [];
  const usable = options.filter((o) => o.source !== "none").map((o) => o.tf);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "[" && e.key !== "]") return;
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (target?.isContentEditable) return;
      if (usable.length === 0) return;
      const at = tf ? usable.indexOf(tf) : -1;
      const next = e.key === "]" ? Math.min(at + 1, usable.length - 1) : Math.max(at - 1, 0);
      const pick = usable[at === -1 ? 0 : next];
      if (pick && pick !== tf) {
        e.preventDefault();
        onTf(pick);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [usable.join(","), tf, onTf]);
  if (options.length === 0) return null;
  const segment = (active: boolean, disabled = false) =>
    cn(
      "rounded-md px-2.5 py-1 font-mono text-[11px] transition-colors",
      active
        ? "bg-foreground text-background"
        : disabled
          ? "cursor-not-allowed text-faint opacity-50"
          : "text-muted-foreground hover:bg-muted hover:text-foreground",
    );
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <div
        className="inline-flex rounded-lg border border-border p-0.5"
        role="radiogroup"
        aria-label="tempo gráfico"
      >
        {options.map((o) => (
          <button
            key={o.tf}
            type="button"
            role="radio"
            aria-checked={o.tf === tf}
            disabled={o.source === "none"}
            onClick={() => onTf(o.tf)}
            className={segment(o.tf === tf, o.source === "none")}
            title={
              o.source === "stored"
                ? `candles de ${tfLabel(o.tf)} importados`
                : o.source === "aggregated"
                  ? `montado a partir dos candles de ${tfLabel(o.from ?? "")}`
                  : `sem candles de ${tfLabel(o.tf)} (nem menores) cobrindo este trade: exporte do Profit`
            }
          >
            {tfLabel(o.tf).replace(" ", "")}
            {o.source === "aggregated" ? "*" : ""}
          </button>
        ))}
      </div>
      <div
        className="inline-flex rounded-lg border border-border p-0.5"
        role="radiogroup"
        aria-label="janela do gráfico"
      >
        {(Object.keys(WINDOW_LABELS) as ChartWindow[]).map((w) => (
          <button
            key={w}
            type="button"
            role="radio"
            aria-checked={w === chartWindow}
            onClick={() => onWindow(w)}
            className={segment(w === chartWindow)}
            title={
              w === "trade"
                ? "o trade com 40 candles de cada lado"
                : w === "day"
                  ? "o pregão inteiro do trade"
                  : "o trade e os 6 dias anteriores"
            }
          >
            {WINDOW_LABELS[w]}
          </button>
        ))}
      </div>
      {options.some((o) => o.source === "aggregated") ? (
        <div className="w-full text-[11px] text-faint">
          * montado a partir de candles menores importados
        </div>
      ) : null}
    </div>
  );
}

function TripDetail({
  trip,
  settings,
  onClose,
  onSaved,
  scrollIntoView,
}: {
  trip: JournalTrip;
  settings: JournalSettings;
  onClose: () => void;
  onSaved: () => void;
  /** Scroll the detail into view when it opens. */
  scrollIntoView: boolean;
}) {
  const [tf, setTf] = useState<string | null>(() => readPref(TF_PREF));
  const [chartWindow, setChartWindow] = useState<ChartWindow>(
    () => (readPref(WINDOW_PREF) as ChartWindow | null) ?? "trade",
  );
  const bars = useAsync(
    (signal) =>
      api.journalTripBars(trip.id, { ...(tf ? { tf } : {}), window: chartWindow }, signal),
    [trip.id, tf, chartWindow],
  );
  const tz = settings.timeZone;
  const panel = useRef<HTMLDivElement>(null);
  // Bring the chart into view when asked (see JournalPage) and its top is
  // not in the upper 60% of the screen (above it, or so low that little of
  // the chart shows); otherwise leave the page where it is.
  useEffect(() => {
    const el = panel.current;
    if (!el || !scrollIntoView) return;
    const top = el.getBoundingClientRect().top;
    if (top < 0 || top > window.innerHeight * 0.6) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, []);
  // The size the toolbar marks and steps from: the one asked for while it
  // loads or when it has candles, else the one the server fell back to.
  const askedUsable =
    tf !== null &&
    (bars.data === null || bars.data.timeframes.some((o) => o.tf === tf && o.source !== "none"));
  const activeTf = askedUsable ? tf : (bars.data?.tf ?? tf);
  const pickTf = (next: string) => {
    setTf(next);
    writePref(TF_PREF, next);
  };
  const pickWindow = (next: ChartWindow) => {
    setChartWindow(next);
    writePref(WINDOW_PREF, next);
  };
  return (
    <Panel className="mt-4 scroll-mt-4" ref={panel}>
      <PanelHeader
        right={
          <button
            type="button"
            onClick={onClose}
            className="text-faint hover:text-foreground"
            aria-label="fechar"
          >
            <X className="size-4" />
          </button>
        }
      >
        {fmtDate(trip.tradeDate)} · {trip.symbol} ({trip.rawSymbols.join(", ")}) ·{" "}
        {trip.direction === "long" ? "compra" : "venda"} · id {trip.id.slice(0, 8)}
      </PanelHeader>
      <div className="grid gap-6 p-4 lg:grid-cols-[3fr_2fr]">
        <div>
          <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
            <span
              className={cn("stat text-2xl font-medium tracking-tight", moneyTone(trip.netPnl))}
            >
              {fmtMoney(trip.netPnl, true)}
            </span>
            <span className="stat font-mono text-xs text-muted-foreground">
              {fmtNumber(trip.points, 1)} pts × {trip.quantity} · {fmtPrice(trip.avgEntry)} →{" "}
              {fmtPrice(trip.avgExit)} · {clock(trip.entryAt, tz)}–{clock(trip.exitAt, tz)} ·{" "}
              {fmtDuration(trip.durationMin)}
            </span>
          </div>
          <div className="stat mt-1 font-mono text-[11px] text-faint">
            bruto {fmtMoney(trip.grossPnl, true)} · taxas {fmtMoney(trip.fees)} · multiplicador{" "}
            {trip.multiplier} · posição máx. {trip.maxPosition}
            {trip.mae !== null
              ? ` · contra ${fmtNumber(trip.mae, 1)} pts · a favor ${fmtNumber(trip.mfe, 1)} pts`
              : ""}
            {trip.mae !== null && trip.excursionTf !== null && trip.excursionTf !== "1m"
              ? ` (medido em candles de ${tfLabel(trip.excursionTf)}: aproximado)`
              : ""}
          </div>
          <div className="mt-4">
            <ChartToolbar
              data={bars.data}
              tf={activeTf}
              chartWindow={chartWindow}
              onTf={pickTf}
              onWindow={pickWindow}
            />
            {bars.loading && bars.data === null ? <Skeleton className="h-64 w-full" /> : null}
            {bars.error ? <JErrorNote error={bars.error} compact /> : null}
            {bars.data && bars.data.bars.length > 0 ? (
              <div className={cn(bars.loading && "opacity-60 transition-opacity")}>
                <TradeChart
                  bars={bars.data.bars}
                  trip={trip}
                  tz={tz}
                  tf={bars.data.tf}
                  levels={{ stopPoints: trip.note?.stopPoints ?? null }}
                />
                <div className="stat mt-1 flex flex-wrap gap-x-3 font-mono text-[11px] text-faint">
                  <span>
                    {bars.data.bars.length.toLocaleString("pt-BR")} candles de{" "}
                    {tfLabel(bars.data.tf)}
                    {bars.data.aggregatedFrom.length > 0
                      ? ` (${bars.data.source === "mixed" ? "parte " : ""}montados a partir de ${bars.data.aggregatedFrom.map(tfLabel).join(" e ")})`
                      : ""}
                  </span>
                  {bars.data.requestedTf ? (
                    <span className="text-warning">
                      sem candles de {tfLabel(bars.data.requestedTf)} para este trade; mostrando{" "}
                      {tfLabel(bars.data.tf)}
                    </span>
                  ) : null}
                  {bars.data.truncated ? (
                    <span className="text-warning">
                      janela grande demais: mostrando os{" "}
                      {bars.data.bars.length.toLocaleString("pt-BR")} candles que terminam logo
                      depois do trade; use um tempo gráfico maior para ver a janela inteira
                    </span>
                  ) : null}
                  <span>passe o mouse para ver cada candle · [ e ] trocam o tempo gráfico</span>
                </div>
              </div>
            ) : null}
            {bars.data && bars.data.bars.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
                Sem gráfico: não há candles de {trip.rawSymbols.join("/")} em{" "}
                {fmtDate(trip.tradeDate)}. No Profit, exporte o gráfico desse contrato (1, 5, 15 ou
                60 minutos) cobrindo esse dia e use <b>Importar barras (Profit)</b>.
              </div>
            ) : null}
          </div>
          <table className="mt-4 w-full text-xs">
            <thead>
              <tr>
                <th className={tableHeadClass}>Hora</th>
                <th className={tableHeadClass}>Execução</th>
                <th className={tableHeadClass}>Qtd</th>
                <th className={tableHeadClass}>Preço</th>
                <th className={tableHeadClass}>Taxa</th>
              </tr>
            </thead>
            <tbody className="stat font-mono">
              {trip.legs.map((l, i) => (
                <tr key={`${l.fillId}-${i}`} className="border-t border-white/[0.05]">
                  <td className="py-1 pr-3">{clock(l.executedAt, tz)}</td>
                  <td className="py-1 pr-3">
                    {l.side === "buy" ? "compra" : "venda"} (
                    {l.role === "entry" ? "entrada" : "saída"})
                  </td>
                  <td className="py-1 pr-3">{l.quantity}</td>
                  <td className="py-1 pr-3">{fmtPrice(l.price)}</td>
                  <td className="py-1 pr-3">{fmtMoney(l.fee)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <TripEditor trip={trip} settings={settings} onSaved={onSaved} />
      </div>
    </Panel>
  );
}

/* --------------------------------------------------------------- settings */

function SettingsPanel({
  settings,
  symbols,
  onSaved,
}: {
  settings: JournalSettings;
  symbols: string[];
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState(settings);
  const [setupsText, setSetupsText] = useState(settings.setups.join(", "));
  const [tagsText, setTagsText] = useState(settings.tags.join(", "));
  const [error, setError] = useState<Error | null>(null);
  const [saved, setSaved] = useState(false);
  const [invalid, setInvalid] = useState<Set<string>>(new Set());
  const rows = [...new Set([...symbols, ...Object.keys(settings.contracts)])].sort();
  const setContract = (
    sym: string,
    key: "multiplier" | "feePerContract",
    n: number | undefined | null,
  ) => {
    setInvalid((prev) => {
      const next = new Set(prev);
      if (n === null) next.add(`${sym}.${key}`);
      else next.delete(`${sym}.${key}`);
      return next;
    });
    if (n === null) return;
    setDraft((d) => {
      const c = { ...(d.contracts[sym] ?? {}) };
      if (n === undefined) delete c[key];
      else c[key] = n;
      return { ...d, contracts: { ...d.contracts, [sym]: c } };
    });
    setSaved(false);
  };
  const split = (s: string) =>
    s
      .split(",")
      .map((x) => x.trim())
      .filter((x) => x !== "");
  const save = async () => {
    setError(null);
    try {
      await api.saveJournalSettings({
        ...draft,
        setups: split(setupsText),
        tags: split(tagsText),
      });
      setSaved(true);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    }
  };
  return (
    <Panel className="mt-6 p-4">
      <SectionLabel>Configuração dos contratos</SectionLabel>
      <p className="mt-2 max-w-3xl text-xs leading-relaxed text-muted-foreground">
        Valor do ponto por contrato (WIN R$0,20 · WDO R$10 · BIT R$0,01; quando o extrato é um
        relatório de operações do Profit, o valor é conferido com o resultado dele) e custo por
        contrato por lado (corretagem + emolumentos) que não venha no extrato. Em branco usa o
        padrão. Alterar aqui recalcula todo o histórico.
      </p>
      <table className="mt-3 text-sm">
        <thead>
          <tr>
            <th className={tableHeadClass}>Ativo</th>
            <th className={tableHeadClass}>R$ por ponto</th>
            <th className={tableHeadClass}>Custo por contrato/lado</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((sym) => (
            <tr key={sym}>
              <td className="py-1 pr-3 font-mono text-xs">{sym}</td>
              <td className="py-1 pr-3">
                <DecimalInput
                  aria-label={`multiplicador ${sym}`}
                  className="w-28 font-mono text-xs"
                  placeholder="padrão"
                  value={draft.contracts[sym]?.multiplier}
                  valid={(n) => n > 0}
                  invalidText="o valor do ponto é um número maior que zero (ex.: 0,20)"
                  onChange={(n) => setContract(sym, "multiplier", n)}
                />
              </td>
              <td className="py-1 pr-3">
                <DecimalInput
                  aria-label={`custo ${sym}`}
                  className="w-28 font-mono text-xs"
                  placeholder="0"
                  value={draft.contracts[sym]?.feePerContract}
                  valid={(n) => n >= 0}
                  invalidText="o custo é um número, zero ou mais (ex.: 0,25)"
                  onChange={(n) => setContract(sym, "feePerContract", n)}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <Labeled label="Setups sugeridos (separados por vírgula)">
          <input
            className={inputClass}
            value={setupsText}
            onChange={(e) => setSetupsText(e.target.value)}
          />
        </Labeled>
        <Labeled label="Tags sugeridas (separadas por vírgula)">
          <input
            className={inputClass}
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
          />
        </Labeled>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button variant="primary" disabled={invalid.size > 0} onClick={() => void save()}>
          Salvar configuração
        </Button>
        {saved ? <span className="text-xs text-success">✓ salvo</span> : null}
        {invalid.size > 0 ? (
          <span className="text-xs text-warning">
            corrija os campos marcados: valor do ponto maior que zero, custo zero ou mais (use
            vírgula ou ponto nos decimais)
          </span>
        ) : null}
        {error ? <JErrorNote error={error} compact /> : null}
      </div>
    </Panel>
  );
}

/* ------------------------------------------------------------------- page */

/** One row of the trade table; memoized so a click re-renders two rows, not thousands. */
const TripRow = memo(function TripRow({
  t,
  selected,
  tz,
  onSelect,
}: {
  t: JournalTrip;
  selected: boolean;
  tz: string;
  onSelect: (id: string) => void;
}) {
  return (
    <tr
      onClick={() => onSelect(t.id)}
      className={cn(
        "cursor-pointer border-t border-white/[0.05] hover:bg-white/[0.03]",
        selected && "bg-white/[0.05]",
      )}
    >
      <td className="stat py-2 pr-3 font-mono text-xs">{fmtDate(t.tradeDate)}</td>
      <td className="stat py-2 pr-3 font-mono text-xs">
        {clock(t.entryAt, tz)}–{clock(t.exitAt, tz)}
      </td>
      <td className="py-2 pr-3 font-mono text-xs">{t.symbol}</td>
      <td className="py-2 pr-3">
        <Badge tone={t.direction === "long" ? "green" : "red"}>
          {t.direction === "long" ? "compra" : "venda"}
        </Badge>
      </td>
      <td className="stat py-2 pr-3 font-mono text-xs">{t.quantity}</td>
      <td className="stat py-2 pr-3 font-mono text-xs">{fmtPrice(t.avgEntry)}</td>
      <td className="stat py-2 pr-3 font-mono text-xs">{fmtPrice(t.avgExit)}</td>
      <td className={cn("stat py-2 pr-3 font-mono text-xs", moneyTone(t.points))}>
        {fmtNumber(t.points, 1)}
      </td>
      <td className={cn("stat py-2 pr-3 font-mono text-xs", moneyTone(t.netPnl))}>
        {t.status === "open" ? <Badge tone="warn">aberto</Badge> : fmtMoney(t.netPnl, true)}
      </td>
      <td className="stat py-2 pr-3 font-mono text-xs text-muted-foreground">
        {t.mae === null ? "—" : `${fmtNumber(t.mae, 0)} / ${fmtNumber(t.mfe, 0)}`}
      </td>
      <td className="py-2 pr-3 text-xs">
        {t.note?.setup ?? <span className="text-faint">—</span>}
        {t.note?.tags && t.note.tags.length > 0 ? (
          <span className="ml-1.5 text-faint">· {t.note.tags.join(", ")}</span>
        ) : null}
        {t.note?.notes ? <span className="ml-1.5 text-faint">✎</span> : null}
      </td>
    </tr>
  );
});

export function JournalPage() {
  const [query, setQuery] = useState<JournalQuery>({ by: "setup" });
  const [selected, setSelected] = useState<string | null>(null);
  const [imported, setImported] = useState<JournalImportResult | null>(null);
  const [barsImported, setBarsImported] = useState<BarsImportResult | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const view = useAsync((signal) => api.journal(query, signal), [JSON.stringify(query)]);
  const data = view.data;
  const trip = useMemo(() => data?.trips.find((t) => t.id === selected) ?? null, [data, selected]);
  const set = (patch: Partial<JournalQuery>) => setQuery((q) => ({ ...q, ...patch }));
  const tz = data?.settings.timeZone ?? "America/Sao_Paulo";
  const trips = useMemo(() => [...(data?.trips ?? [])].reverse(), [data]);
  const [shown, setShown] = useState(TABLE_PAGE);
  const queryKey = JSON.stringify(query);
  useEffect(() => setShown(TABLE_PAGE), [queryKey]);
  // Opening a trade scrolls to its chart below Tailwind's lg breakpoint
  // (1024px: the detail stacks screens away from the row) and whenever no
  // trade was open (the first one, or after closing one); going through
  // trades one after another on a wide screen keeps the table where it is.
  const scrollToDetail = useRef(true);
  const onSelect = useCallback((id: string) => {
    setSelected((s) => {
      scrollToDetail.current = s === null || window.matchMedia("(max-width: 1023px)").matches;
      return s === id ? null : id;
    });
  }, []);

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-medium tracking-tight">Diário de trades</h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            Suas operações reais, agrupadas da entrada até zerar a posição. Anote o setup, o que fez
            certo ou errado e acompanhe se está indo bem, com o tamanho da amostra em cada número.
          </p>
        </div>
        <div className="flex items-start gap-2">
          <Button onClick={() => setShowSettings((s) => !s)}>
            {showSettings ? "Fechar configuração" : "Configurar"}
          </Button>
          <BarsImportButton
            onStart={() => setBarsImported(null)}
            onDone={(r) => {
              setBarsImported(r);
              view.reload();
            }}
          />
          <ImportButton
            onStart={() => setImported(null)}
            onDone={(r) => {
              setImported(r);
              view.reload();
            }}
          />
        </div>
      </div>

      {imported ? (
        <ImportReport result={imported} onClose={() => setImported(null)} onUndone={view.reload} />
      ) : null}
      {barsImported ? (
        <BarsImportReport result={barsImported} onClose={() => setBarsImported(null)} />
      ) : null}
      {showSettings && data ? (
        <SettingsPanel settings={data.settings} symbols={data.symbols} onSaved={view.reload} />
      ) : null}

      {view.error ? (
        <div className="mt-8">
          <JErrorNote error={view.error} />
        </div>
      ) : null}

      {view.loading && data === null ? (
        <div className="mt-8 grid gap-3 sm:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
      ) : null}

      {data && data.fills === 0 ? (
        <div className="mt-8">
          <EmptyState title="O diário está vazio">
            <p>
              Exporte suas execuções da plataforma (Profit, Tryd, MetaTrader, extrato da corretora)
              em CSV e clique em <b>Importar extrato</b>. Funciona com uma linha por execução
              (Ativo; C/V; Qtd; Preço; Data/Hora; Taxas) ou uma linha por operação (Ativo; Abertura;
              Fechamento; Qtd; Lado; Preço Compra; Preço Venda). Importar o mesmo arquivo de novo
              não duplica nada.
            </p>
          </EmptyState>
        </div>
      ) : null}

      {data && data.fills > 0 ? (
        <>
          <div className="mt-8 flex flex-wrap items-end gap-3">
            <Labeled label="De">
              <TextInput
                type="date"
                value={query.from ?? ""}
                onChange={(v) => set({ from: v || undefined })}
              />
            </Labeled>
            <Labeled label="Até">
              <TextInput
                type="date"
                value={query.to ?? ""}
                onChange={(v) => set({ to: v || undefined })}
              />
            </Labeled>
            <Labeled label="Ativo">
              <NativeSelect
                value={query.symbol ?? ""}
                onChange={(e) => set({ symbol: e.target.value || undefined })}
              >
                <option value="">todos</option>
                {data.symbols.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </NativeSelect>
            </Labeled>
            <Labeled label="Setup">
              <NativeSelect
                value={query.setup ?? ""}
                onChange={(e) => set({ setup: e.target.value || undefined })}
              >
                <option value="">todos</option>
                {data.setupsInUse.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </NativeSelect>
            </Labeled>
            <Labeled label="Lado">
              <NativeSelect
                value={query.direction ?? ""}
                onChange={(e) =>
                  set({ direction: (e.target.value || undefined) as JournalQuery["direction"] })
                }
              >
                <option value="">ambos</option>
                <option value="long">compra</option>
                <option value="short">venda</option>
              </NativeSelect>
            </Labeled>
            <Labeled label="Tag">
              <NativeSelect
                value={query.tag ?? ""}
                onChange={(e) => set({ tag: e.target.value || undefined })}
              >
                <option value="">todas</option>
                {data.settings.tags.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </NativeSelect>
            </Labeled>
          </div>

          <div className="mt-6">
            <SummaryGrid s={data.summary} />
          </div>

          {data.equity.length > 1 ? (
            <div className="mt-4 grid gap-4 lg:grid-cols-[3fr_2fr]">
              <Panel className="p-4">
                <SectionLabel>Resultado acumulado</SectionLabel>
                <div className="mt-3">
                  <EquityChart points={data.equity} />
                </div>
              </Panel>
              <Panel className="p-4">
                <SectionLabel>Resultado por dia</SectionLabel>
                <div className="mt-3">
                  <DailyBars days={data.days} />
                </div>
              </Panel>
            </div>
          ) : null}

          <Panel className="mt-4">
            <PanelHeader
              right={
                <NativeSelect
                  aria-label="agrupar por"
                  value={query.by ?? "setup"}
                  onChange={(e) => set({ by: e.target.value as JournalGroupBy })}
                >
                  {GROUPS.map((g) => (
                    <option key={g.id} value={g.id}>
                      por {g.label.toLowerCase()}
                    </option>
                  ))}
                </NativeSelect>
              }
            >
              onde você ganha e onde perde
            </PanelHeader>
            <div className="overflow-x-auto p-4">
              <table className="w-full text-sm">
                <thead>
                  <tr>
                    <th className={tableHeadClass}>
                      {GROUPS.find((g) => g.id === data.groupBy)?.label}
                    </th>
                    <th className={tableHeadClass}>Trades</th>
                    <th className={tableHeadClass}>Resultado</th>
                    <th className={tableHeadClass}>Taxa de acerto</th>
                    <th className={tableHeadClass}>Payoff</th>
                    <th className={tableHeadClass}>Fator de lucro</th>
                    <th className={tableHeadClass}>Expectativa</th>
                  </tr>
                </thead>
                <tbody>
                  {data.groups.map((g) => (
                    <tr key={g.key} className="border-t border-white/[0.05]">
                      <td className="py-2 pr-3">
                        {g.key === NO_SETUP ? <span className="text-faint">{g.key}</span> : g.key}
                      </td>
                      <td className="stat py-2 pr-3 font-mono text-xs">{g.summary.trades}</td>
                      <td
                        className={cn("stat py-2 pr-3 font-mono text-xs", moneyTone(g.summary.net))}
                      >
                        {fmtMoney(g.summary.net, true)}
                      </td>
                      <td className="py-2 pr-3">
                        <EstimateInline
                          facts={{
                            estimate: g.summary.winRate?.estimate ?? null,
                            ci95: g.summary.winRate?.ci95 ?? null,
                            n: g.summary.trades,
                            lowSample: g.summary.winRate?.lowSample ?? false,
                          }}
                        />
                      </td>
                      <td className="stat py-2 pr-3 font-mono text-xs">
                        {fmtNumber(g.summary.payoff)}
                      </td>
                      <td className="stat py-2 pr-3 font-mono text-xs">
                        {fmtNumber(g.summary.profitFactor)}
                      </td>
                      <td
                        className={cn(
                          "stat py-2 pr-3 font-mono text-xs",
                          moneyTone(g.summary.expectancy),
                        )}
                      >
                        {fmtMoney(g.summary.expectancy, true)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-3 text-xs text-faint">
                Com poucos trades o intervalo da taxa de acerto é largo: compare os intervalos, não
                só os percentuais.
              </p>
            </div>
          </Panel>

          {trip ? (
            <TripDetail
              key={trip.id}
              scrollIntoView={scrollToDetail.current}
              trip={trip}
              settings={data.settings}
              onClose={() => setSelected(null)}
              onSaved={view.reload}
            />
          ) : null}

          <Panel className="mt-4">
            <PanelHeader>
              {data.trips.length} trades · clique em um para ver o gráfico e anotar
            </PanelHeader>
            <div className="overflow-x-auto p-4">
              <table className="w-full text-sm">
                <thead>
                  <tr>
                    <th className={tableHeadClass}>Data</th>
                    <th className={tableHeadClass}>Horário</th>
                    <th className={tableHeadClass}>Ativo</th>
                    <th className={tableHeadClass}>Lado</th>
                    <th className={tableHeadClass}>Qtd</th>
                    <th className={tableHeadClass}>Entrada</th>
                    <th className={tableHeadClass}>Saída</th>
                    <th className={tableHeadClass}>Pontos</th>
                    <th className={tableHeadClass}>Resultado</th>
                    <th className={tableHeadClass}>Contra / a favor</th>
                    <th className={tableHeadClass}>Setup</th>
                  </tr>
                </thead>
                <tbody>
                  {trips.slice(0, shown).map((t) => (
                    <TripRow
                      key={t.id}
                      t={t}
                      selected={t.id === selected}
                      tz={tz}
                      onSelect={onSelect}
                    />
                  ))}
                </tbody>
              </table>
              {trips.length > shown ? (
                <div className="mt-3 flex items-center gap-3 text-xs text-muted-foreground">
                  <span>
                    mostrando os {shown.toLocaleString("pt-BR")} mais recentes de{" "}
                    {trips.length.toLocaleString("pt-BR")}
                  </span>
                  <Button onClick={() => setShown((n) => n + TABLE_PAGE)}>
                    mostrar mais {Math.min(TABLE_PAGE, trips.length - shown)}
                  </Button>
                  <Button onClick={() => setShown(trips.length)}>mostrar todos</Button>
                </div>
              ) : null}
            </div>
          </Panel>
          <p className="mt-4 text-xs text-faint">
            Seus resultados passados, com o tamanho da amostra. Não são previsão nem recomendação.
          </p>
        </>
      ) : null}
    </div>
  );
}
