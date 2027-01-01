import { createHash } from "node:crypto";
import type { Decision, WorkMode } from "./decision.ts";
import { classifySQL } from "./sql/sql-access-policy.ts";
import type { StatementClass } from "./sql/statement-class.ts";
import { isSqlDialect, type SqlDialect } from "./sql/types.ts";

export const SQL_RULE = "FR-11";

// Pi prefixes MCP tools with `mcp__<server>__`, and gateways such as ino2api-db add
// another `<service>__` layer (e.g. `mcp__ino2api_db__dbhub__execute_sql`). DBHub then
// appends `_<source>` for multi-source setups, and Pi may truncate long names with a hash suffix.
const SQL_TOOL_NAME = /^(?:mcp__.*__)?execute_sql(?:_|$)/;
const SQL_DESCRIPTION_TARGET = /Execute SQL queries on the (?:'([^']+)' )?([a-z0-9_]+) database/i;

export interface SqlToolMeta {
  sourceId?: string;
  /** Raw connector type from the tool description, even when unsupported. */
  rawDialect?: string;
  dialect?: SqlDialect;
}

/** Parse the connection id and database type from DBHub's execute_sql description. */
export function parseSqlToolDescription(description: string | undefined): SqlToolMeta {
  if (typeof description !== "string") return {};
  const pattern = new RegExp(SQL_DESCRIPTION_TARGET.source, "gi");
  let last: RegExpExecArray | undefined;
  for (let match = pattern.exec(description); match; match = pattern.exec(description)) last = match;
  if (!last) return {};
  const raw = last[2]?.toLowerCase();
  return {
    ...(last[1] === undefined ? {} : { sourceId: last[1] }),
    ...(raw === undefined ? {} : { rawDialect: raw, ...(isSqlDialect(raw) ? { dialect: raw } : {}) }),
  };
}

/** Whether this tool name is DBHub's execute_sql (any MCP namespace / source suffix / truncated suffix).
 * Identification is strictly by tool name — description never triggers SQL enforcement. */
export function isSqlTool(toolName: string): boolean {
  return SQL_TOOL_NAME.test(toolName);
}

function classReason(cls: StatementClass): string {
  switch (cls) {
    case "read":
      return "read-only query";
    case "dml":
      return "data modification (INSERT/UPDATE/DELETE/MERGE)";
    case "ddl":
      return "schema change (CREATE/ALTER/DROP/TRUNCATE/RENAME)";
    case "admin":
      return "privileged or server-side operation (file/network/admin)";
    case "unknown":
      return "unrecognized, ambiguous, or unparseable statement";
  }
}

export interface SqlDecisionRequest {
  mode: WorkMode;
  toolName: string;
  /** DBHub tool description, used only to parse connection id and dialect after the name matches. */
  description?: string;
  input: Record<string, unknown>;
}

function sqlHash(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

function dialectText(meta: SqlToolMeta): string {
  if (meta.dialect !== undefined) return meta.dialect;
  if (meta.rawDialect !== undefined) return `${meta.rawDialect} (unsupported; treated as non-read-only)`;
  return "unknown (treated as non-read-only)";
}

/**
 * Decide a DBHub execute_sql call. Returns undefined when the tool is not execute_sql.
 * Never throws: classification failures become "unknown" so callers cannot fail open.
 */
export async function decideSqlRequest(req: SqlDecisionRequest): Promise<Decision | undefined> {
  const { mode, toolName, description, input } = req;
  if (!isSqlTool(toolName)) return undefined;
  if (mode === "yolo") {
    return { action: "allow", rule: "yolo", reason: "[yolo] yolo mode, all operations allowed" };
  }

  let meta: SqlToolMeta = {};
  let raw: unknown;
  let cls: StatementClass = "unknown";
  let sqlText = "(sql argument unavailable)";
  const extraDetails: string[] = [];
  try {
    meta = parseSqlToolDescription(description);
    raw = input !== null && typeof input === "object" ? (input as Record<string, unknown>)["sql"] : undefined;
    if (typeof raw !== "string") {
      sqlText = `(sql argument is missing or not a string: ${JSON.stringify(raw ?? null)})`;
    } else {
      sqlText = raw;
      if (raw.trim() !== "" && meta.dialect !== undefined) {
        try {
          cls = await classifySQL(raw, meta.dialect);
        } catch {
          cls = "unknown";
          extraDetails.push("classifier error: treated as non-read-only");
        }
      }
    }
  } catch {
    cls = "unknown";
    extraDetails.push("decision error: treated as non-read-only");
  }

  const label = `[sql:${toolName}]`;
  const details = [
    `connection: ${meta.sourceId ?? "(single source)"}`,
    `dialect: ${dialectText(meta)}`,
    `class: ${cls} — ${classReason(cls)}`,
    ...(typeof raw !== "string" ? ["sql: missing or non-string argument"] : []),
    ...extraDetails,
  ];
  const sqlBlock = {
    text: sqlText,
    ...(meta.dialect ?? meta.rawDialect ? { dialect: meta.dialect ?? meta.rawDialect } : {}),
    ...(meta.sourceId === undefined ? {} : { sourceId: meta.sourceId }),
    statementClass: cls,
  };

  if (cls === "read") {
    return { action: "allow", rule: SQL_RULE, reason: `${label} read-only SQL allowed`, details, sql: sqlBlock };
  }

  if (mode === "plan") {
    return {
      action: "deny",
      rule: SQL_RULE,
      reason: `${label} Plan mode forbids non-readonly SQL (${classReason(cls)}). Use /build to run write SQL.`,
      details,
      approvalId: sqlHash(sqlText),
      sql: sqlBlock,
    };
  }

  return {
    action: "ask",
    rule: SQL_RULE,
    reason: `${label} ${cls === "unknown" ? "unclassified SQL" : "non-readonly SQL"} requires confirmation (${classReason(cls)})`,
    details,
    approvalId: sqlHash(sqlText),
    sql: sqlBlock,
  };
}
