import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const FORMS = [
  "unknown",
  "select",
  "show",
  "plan",
  "insert",
  "update",
  "delete",
  "create",
  "alter",
  "drop",
  "rename",
  "truncate",
  "grant",
  "revoke",
] as const;
type Form = (typeof FORMS)[number];

export interface OmniFacts {
  form: Form;
  target: Form | "";
  analyze: boolean;
  into: boolean;
  calls: string[];
  limit?: { sql?: string; parameter?: number };
}
export type OmniDialect = "mysql" | "mariadb";

export interface OmniSegment {
  start: number;
  end: number;
  empty: boolean;
}

interface Lexical {
  first: string;
  definition?: "view" | "routine";
  complete: boolean;
  spans: Array<[number, number, number]>;
}

type AdapterCall = (dialect: string, sql: string, mode: number, cap: number) => unknown;
type Calls = Record<"inspectSQL" | "splitSQL" | "lexSQL", AdapterCall>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isForm(value: unknown): value is Form {
  return typeof value === "string" && (FORMS as readonly string[]).includes(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function parseFacts(raw: unknown): OmniFacts {
  if (!isRecord(raw)) throw new Error("invalid facts");
  const keys = new Set(["form", "target", "analyze", "into", "calls", "limit"]);
  if (Object.keys(raw).some((key) => !keys.has(key))) throw new Error("invalid facts");
  const { form, target, analyze, into, calls, limit } = raw;
  if (!isForm(form)) throw new Error("invalid form");
  if (typeof target !== "string" || (target !== "" && !isForm(target))) throw new Error("invalid target");
  if (typeof analyze !== "boolean" || typeof into !== "boolean") throw new Error("invalid flags");
  if (!Array.isArray(calls) || calls.some((call) => typeof call !== "string")) throw new Error("invalid calls");
  let parsedLimit: OmniFacts["limit"];
  if (limit !== undefined) {
    if (!isRecord(limit)) throw new Error("invalid limit");
    const sql = limit.sql;
    const parameter = limit.parameter;
    if (sql !== undefined && typeof sql !== "string") throw new Error("invalid limit.sql");
    if (parameter !== undefined && !isNonNegativeInt(parameter)) throw new Error("invalid limit.parameter");
    parsedLimit = {
      ...(sql === undefined ? {} : { sql }),
      ...(parameter === undefined ? {} : { parameter }),
    };
  }
  if (form === "unknown") return { form, target: target as Form | "", analyze, into, calls, ...(parsedLimit ? { limit: parsedLimit } : {}) };
  if (form === "plan") {
    if (target === "") throw new Error("plan target missing");
  } else if (target !== "" || analyze) {
    throw new Error("unexpected target or analyze");
  }
  return { form, target: target as Form | "", analyze, into, calls, ...(parsedLimit ? { limit: parsedLimit } : {}) };
}

function parseLexical(raw: unknown): Lexical {
  if (!isRecord(raw)) throw new Error("invalid lexical");
  const { first, definition, complete, spans } = raw;
  if (typeof first !== "string" || typeof complete !== "boolean") throw new Error("invalid lexical");
  if (definition !== undefined && definition !== "view" && definition !== "routine") throw new Error("invalid definition");
  if (!Array.isArray(spans)) throw new Error("invalid spans");
  const parsedSpans: Array<[number, number, number]> = [];
  for (const span of spans) {
    if (!Array.isArray(span) || span.length !== 3) throw new Error("invalid span");
    const [start, end, kind] = span;
    if (!isNonNegativeInt(start) || !isNonNegativeInt(end) || end <= 0 || !isNonNegativeInt(kind) || kind > 3) {
      throw new Error("invalid span");
    }
    parsedSpans.push([start, end, kind]);
  }
  return { first, ...(definition === undefined ? {} : { definition }), complete, spans: parsedSpans };
}

function parseSegmentNumbers(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.some((n) => !isNonNegativeInt(n))) throw new Error("invalid segments");
  return raw;
}

function loadAssets() {
  const base = new URL("./vendor/omni/", import.meta.url);
  return {
    bytes: readFileSync(new URL("adapter.wasm", base)),
    glue: readFileSync(new URL("wasm_exec.cjs", base), "utf8"),
  };
}

export class OmniError extends Error {
  readonly code: "INVALID_INPUT" | "EXECUTION_ERROR";
  constructor(message: string, code: "INVALID_INPUT" | "EXECUTION_ERROR" = "EXECUTION_ERROR") {
    super(message);
    this.code = code;
  }
}

const retiredMessage = "MySQL/MariaDB SQL analysis failed. Restart Pi to restore SQL analysis.";

export class OmniRuntime {
  private initialized = false;
  private failed = false;
  private calls?: Calls;
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly assets: () => { bytes: Buffer; glue: string };

  constructor(assets = loadAssets) {
    this.assets = assets;
  }

  private retire = () => {
    if (this.failed) return;
    this.failed = true;
    this.calls = undefined;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  };

  private schedule = (resume: () => void, delay: number) => {
    if (this.failed) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.failed) return;
      try {
        resume();
      } catch {
        this.retire();
      }
    }, delay);
    this.timers.add(timer);
    return timer;
  };

  prepare(): void {
    if (this.initialized) return;
    if (!this.failed) {
      try {
        const { bytes, glue } = this.assets();
        const silent = () => {};
        const context = createContext({
          bytes,
          crypto: globalThis.crypto,
          performance,
          TextEncoder,
          TextDecoder,
          console: { log: silent, warn: silent, error: silent },
          fail: this.retire,
          setTimeout: this.schedule,
          clearTimeout: (timer: NodeJS.Timeout) => {
            this.timers.delete(timer);
            clearTimeout(timer);
          },
        });
        runInContext(glue, context);
        runInContext(
          `
          fs.writeSync = (_fd, data) => data.length;
          const go = new Go();
          go.exit = fail;
          const module = new WebAssembly.Module(new Uint8Array(bytes));
          delete globalThis.bytes;
          const instance = new WebAssembly.Instance(module, go.importObject);
          go.run(instance).then(fail, fail);
          if (go.exited || typeof inspectSQL !== "function" || typeof splitSQL !== "function" || typeof lexSQL !== "function") fail();
        `,
          context,
        );
        if (!this.failed) {
          this.calls = {
            inspectSQL: context.inspectSQL,
            splitSQL: context.splitSQL,
            lexSQL: context.lexSQL,
          };
          this.initialized = true;
          return;
        }
      } catch {
        this.retire();
      }
    }
    throw new OmniError("Cannot load the bundled MySQL/MariaDB parser.");
  }

  private call<T>(name: keyof Calls, dialect: OmniDialect, sql: string, read: (raw: string) => T, mode = 0, cap = 0): T {
    this.prepare();
    if (this.calls) {
      try {
        const raw = this.calls[name](dialect, sql, mode, cap);
        if (!this.failed && typeof raw === "string" && raw.length <= 512 * 1024) {
          if (raw !== "analysisError") return read(raw);
        } else {
          this.retire();
        }
      } catch {
        this.retire();
      }
    }
    if (this.failed) throw new OmniError(retiredMessage);
    throw new OmniError("MySQL/MariaDB SQL analysis failed.");
  }

  inspect(dialect: OmniDialect, sql: string, mode = 0, cap = 0): OmniFacts | null {
    return this.call(
      "inspectSQL",
      dialect,
      sql,
      (raw) => (raw === "parseError" ? null : parseFacts(JSON.parse(raw))),
      mode,
      cap,
    );
  }

  lex(dialect: OmniDialect, sql: string, mode = 0) {
    return this.call(
      "lexSQL",
      dialect,
      sql,
      (raw) => {
        if (raw === "tooLarge") return null;
        const result = parseLexical(JSON.parse(raw));
        let last = 0;
        for (const [start, end] of result.spans) {
          if (start < last || end <= start || end > sql.length) throw new Error("invalid token range");
          last = end;
        }
        return result;
      },
      mode,
    );
  }

  split(dialect: OmniDialect, sql: string, mode = 0): OmniSegment[] | null {
    if (sql.includes("\0")) return null;
    return this.call(
      "splitSQL",
      dialect,
      sql,
      (raw) => {
        if (raw === "tooLarge") return null;
        const numbers = parseSegmentNumbers(JSON.parse(raw));
        if (numbers.length % 3 !== 0) throw new Error("malformed");
        const segments: OmniSegment[] = [];
        for (let i = 0; i < numbers.length; i += 3) {
          segments.push({
            start: numbers[i]!,
            end: numbers[i + 1]!,
            empty: numbers[i + 2] === 1,
          });
        }
        return segments;
      },
      mode,
    );
  }
}

export const omni = new OmniRuntime();

export function lexMySQL(dialect: OmniDialect, sql: string, mode = 0) {
  return omni.lex(dialect, sql, mode);
}

export function splitMySQL(dialect: OmniDialect, sql: string, mode = 0) {
  return omni.split(dialect, sql, mode);
}

export function inspectMySQL(dialect: OmniDialect, sql: string, mode = 0, cap = 0) {
  return omni.inspect(dialect, sql, mode, cap);
}
