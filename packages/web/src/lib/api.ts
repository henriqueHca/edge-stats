/*
  Typed same-origin client for the `edgestats serve` API. Every type comes
  from the engine itself via type-only imports; nothing from core lands in
  the browser bundle, but the dashboard consumes the exact same envelope
  the CLI and the MCP server emit.
*/
import type {
  FreshnessReport,
  JournalGroupBy,
  JournalSettings,
  JournalView,
  MultiplierCheck,
  TripBarsResult,
  TripNote,
  LiveSetupState,
  Preset,
  PresetRunRequest,
  PresetRunResult,
  QueryRequest,
  QueryResult,
  RegistryEntryDescription,
  SessionBarsResult,
  SessionDetail,
  SymbolConfig,
} from "@luxalgo/edge-stats";

export type {
  DayResult,
  EquityPoint,
  GroupSummary,
  JournalGroupBy,
  JournalSettings,
  JournalSummary,
  JournalTrip,
  JournalView,
  TripBar,
  TripBarsResult,
  TripNote,
  DistributionSummary,
  FreshnessReport,
  GroupResult,
  GuardResult,
  LiveSetupState,
  Preset,
  PresetParam,
  PresetRunRequest,
  PresetRunResult,
  QueryRequest,
  QueryResult,
  RecencyView,
  RegistryEntryDescription,
  SessionBar,
  SessionBarsResult,
  SessionContext,
  SessionDetail,
  SessionLevels,
  SessionOpeningRange,
  SessionRef,
  SessionTimes,
  StabilitySplit,
  SymbolConfig,
} from "@luxalgo/edge-stats";

/** One argument spec of a registry predicate/outcome, as served by /api/registry. */
export type RegistryArg = NonNullable<RegistryEntryDescription["args"]>[number];

export interface HealthResponse {
  ok: boolean;
  fingerprint: string;
}

export interface AdapterInfo {
  id: string;
  title: string;
  doc: string;
  requiresEnv: string[];
}

export interface LiveStateResponse {
  enabled: boolean;
  setups: LiveSetupState[];
}

interface ApiErrorBody {
  error: string;
  hint?: string | null;
  position?: number;
  length?: number;
}

/** A structured API error: message plus the engine's hint and, for DSL syntax errors, the exact offset. */
export class ApiError extends Error {
  readonly status: number;
  readonly hint: string | null;
  readonly position: number | null;
  readonly length: number | null;
  /** The whole response body: some routes send a partial result along with the error. */
  readonly body: unknown;

  constructor(status: number, body: ApiErrorBody) {
    super(body.error);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
    this.hint = body.hint ?? null;
    this.position = typeof body.position === "number" ? body.position : null;
    this.length = typeof body.length === "number" ? body.length : null;
  }
}

async function request<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { ...init, signal: signal ?? null });
  const text = await res.text();
  let body: unknown;
  try {
    body = text.length > 0 ? (JSON.parse(text) as unknown) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const candidate = body as ApiErrorBody | null;
    if (candidate && typeof candidate.error === "string") throw new ApiError(res.status, candidate);
    throw new ApiError(res.status, { error: `request failed with HTTP ${res.status}` });
  }
  return body as T;
}

function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  return request<T>(path, {}, signal);
}

function post<T>(path: string, payload: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
    signal,
  );
}

function put<T>(path: string, payload: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>(
    path,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
    signal,
  );
}

export interface JournalQuery {
  from?: string;
  to?: string;
  symbol?: string;
  setup?: string;
  direction?: "long" | "short";
  tag?: string;
  by?: JournalGroupBy;
}

export interface JournalImportResult {
  added: number;
  duplicates: number;
  /** Orders already in the journal that this file lists further along (a partial fill completed). */
  updated: number;
  total: number;
  symbols: string[];
  layout: "fills" | "round-trips";
  columns: Record<string, string>;
  skipped: { line: number; reason: string }[];
  multipliers: MultiplierCheck[];
  taggedDays: number | null;
  replaced: {
    symbol: string;
    date: string;
    removed: number;
    added: number;
    notesMoved: number;
    notesLost: number;
  }[];
  kept: { symbol: string; date: string; skipped: number }[];
  /** Overlapping trades from another kind of export that do not match: both kept. */
  conflicts: { symbol: string; date: string; trades: number }[];
  /** The file as the journal records it; `journalRemove` undoes the import. */
  source: string;
}

export interface BarsImportResult {
  files: {
    name: string;
    contract: string;
    root: string;
    tfMinutes: number;
    bars: number;
    from: string | null;
    to: string | null;
    added: boolean;
    /** Earlier exports of the same contract and size that this one covers (removed). */
    superseded: number;
    warnings: string[];
  }[];
  errors: { name: string; error: string }[];
  symbols: {
    symbol: string;
    configured: boolean;
    conflict: string | null;
    /** Syncing this symbol failed; its stored bars were kept. */
    syncError?: string;
    timeframes: { tf: string; bars: number; from: string | null; to: string | null }[];
  }[];
  coverage: { symbol: string; trades: number; withBars: number; missingDays: string[] }[];
}

export const api = {
  health: (signal?: AbortSignal) => get<HealthResponse>("/api/health", signal),
  registry: (signal?: AbortSignal) =>
    get<{ entries: RegistryEntryDescription[] }>("/api/registry", signal),
  symbols: (signal?: AbortSignal) => get<{ symbols: SymbolConfig[] }>("/api/symbols", signal),
  presets: (signal?: AbortSignal) => get<{ presets: Preset[] }>("/api/presets", signal),
  freshness: (signal?: AbortSignal) => get<FreshnessReport>("/api/freshness", signal),
  adapters: (signal?: AbortSignal) => get<{ adapters: AdapterInfo[] }>("/api/adapters", signal),
  liveState: (signal?: AbortSignal) => get<LiveStateResponse>("/api/live/state", signal),
  query: (body: QueryRequest, signal?: AbortSignal) =>
    post<QueryResult>("/api/query", body, signal),
  preset: (body: PresetRunRequest, signal?: AbortSignal) =>
    post<PresetRunResult>("/api/preset", body, signal),
  sessions: (ids: string[], signal?: AbortSignal) =>
    post<{ sessions: SessionDetail[] }>("/api/sessions", { ids }, signal),
  journal: (q: JournalQuery, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q))
      if (v !== undefined && v !== "") params.set(k, String(v));
    const qs = params.toString();
    return get<JournalView>(`/api/journal${qs ? `?${qs}` : ""}`, signal);
  },
  journalTripBars: (
    id: string,
    opts: { tf?: string; window?: "trade" | "day" | "week" } = {},
    signal?: AbortSignal,
  ) => {
    const q = new URLSearchParams();
    if (opts.tf) q.set("tf", opts.tf);
    if (opts.window) q.set("window", opts.window);
    const qs = q.toString();
    return get<TripBarsResult>(
      `/api/journal/trips/${encodeURIComponent(id)}/bars${qs ? `?${qs}` : ""}`,
      signal,
    );
  },
  saveTripNote: (id: string, note: TripNote) =>
    put<{ note: TripNote | null }>(`/api/journal/trips/${encodeURIComponent(id)}/note`, note),
  saveJournalSettings: (patch: Partial<JournalSettings>) =>
    put<{ settings: JournalSettings }>("/api/journal/settings", patch),
  journalImport: (body: {
    csv: string;
    filename: string;
    decimal?: "," | ".";
    monthFirst?: boolean;
  }) => post<JournalImportResult>("/api/journal/import", body),
  /** Undo an import: remove the fills one file brought. */
  journalRemove: (source: string) =>
    post<{ source: string; removed: number; total: number }>("/api/journal/remove", { source }),
  /** Profit chart exports (bytes as base64): saved, configured and synced. */
  barsImport: (files: { name: string; base64: string }[]) =>
    post<BarsImportResult>("/api/bars/import", { files }),
  /** One session's bars and derived levels for the session view; `context` = pre-session bars (0-240). */
  sessionBars: (sessionId: string, opts?: { context?: number }, signal?: AbortSignal) => {
    const q = opts?.context === undefined ? "" : `?context=${opts.context}`;
    return get<SessionBarsResult>(
      `/api/sessions/${encodeURIComponent(sessionId)}/bars${q}`,
      signal,
    );
  },
};
