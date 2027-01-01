import type { ParseResult, SqlError } from "./vendor/libpg-query/index.cjs";
import { stricterClass, type StatementClass } from "./statement-class.ts";
import { readOnlyRules } from "./read-only-rules.ts";
import { splitSQLStatements } from "./sql-parser.ts";

type Node = Record<string, any>;
type ExplainStmt = {
  options?: Array<Record<string, any>>;
  query?: Node;
};

type PgParser = typeof import("./vendor/libpg-query/index.cjs");

let parserPromise: Promise<PgParser> | undefined;

async function loadParser(): Promise<PgParser> {
  if (!parserPromise) {
    parserPromise = (async () => {
      const loaded = await import("./vendor/libpg-query/index.cjs");
      const pg = ((loaded as { default?: PgParser }).default ?? loaded) as PgParser;
      await pg.loadModule();
      return pg;
    })();
  }
  return parserPromise;
}

export async function assertPostgresParserLoaded(): Promise<void> {
  await loadParser();
}

const restrictedFunctions: ReadonlySet<string> = new Set(readOnlyRules.postgres.functions);
const ddlNodes = new Set([
  "CreateStmt",
  "CreateTableAsStmt",
  "CreateSchemaStmt",
  "CreateFunctionStmt",
  "CreateSeqStmt",
  "CreateExtensionStmt",
  "CreateTrigStmt",
  "CreateDomainStmt",
  "CreateEnumStmt",
  "CreateRangeStmt",
  "CompositeTypeStmt",
  "IndexStmt",
  "ViewStmt",
  "AlterTableStmt",
  "AlterObjectSchemaStmt",
  "AlterOwnerStmt",
  "AlterFunctionStmt",
  "AlterSeqStmt",
  "AlterEnumStmt",
  "AlterDomainStmt",
  "AlterExtensionStmt",
  "DropStmt",
  "TruncateStmt",
  "RenameStmt",
  "CommentStmt",
]);

/** EXPLAIN options that only shape the plan output. Shared by the parser and keyword checks. */
export const nonExecutingExplainOptions: ReadonlySet<string> = new Set([
  "verbose",
  "costs",
  "settings",
  "generic_plan",
  "buffers",
  "serialize",
  "wal",
  "timing",
  "summary",
  "memory",
  "format",
]);

export async function parsePostgresSQLWithError(
  sql: string,
): Promise<{ parsed: ParseResult } | { error: SqlError }> {
  const pg = await loadParser();
  try {
    return { parsed: pg.parseSync(sql) };
  } catch (error) {
    if (error instanceof pg.SqlError) return { error };
    throw error;
  }
}

export async function parsePostgresSQL(sql: string): Promise<ParseResult | null> {
  if (!sql.trim()) return null;
  const outcome = await parsePostgresSQLWithError(sql);
  return "parsed" in outcome ? outcome.parsed : null;
}

function explainExecutes(stmt: ExplainStmt): boolean {
  let analyze = false;
  for (const option of stmt.options ?? []) {
    const def = "DefElem" in option ? option.DefElem : undefined;
    if (!def) return true;
    if (def.defname === "analyze") {
      const value = def.arg;
      analyze =
        value && "String" in value
          ? !["false", "off", "0"].includes(value.String.sval?.toLowerCase() ?? "")
          : value && "Integer" in value
            ? value.Integer.ival !== 0
            : value && "Boolean" in value
              ? value.Boolean.boolval === true
              : true;
    } else if (!nonExecutingExplainOptions.has(def.defname ?? "")) {
      return true;
    }
  }
  return analyze;
}

function isRestrictedName(name: Node | undefined): boolean {
  return !!name && "String" in name && restrictedFunctions.has(name.String.sval ?? "");
}

function callsRestrictedFunction(node: Node): boolean {
  if ("FuncCall" in node) return isRestrictedName(node.FuncCall.funcname?.slice(-1)[0]);
  if ("A_Indirection" in node) return !!node.A_Indirection.indirection?.some(isRestrictedName);
  if ("ColumnRef" in node) {
    const fields = node.ColumnRef.fields;
    return !!fields && fields.length >= 2 && isRestrictedName(fields[fields.length - 1]);
  }
  return false;
}

function classifyChildren(value: unknown, restrictFunctions: boolean): StatementClass {
  if (!value || typeof value !== "object") return "read";
  if (!Array.isArray(value)) {
    const node = value as Node;
    if (restrictFunctions && callsRestrictedFunction(node)) return "admin";
    if (Object.keys(value).some((key) => key.endsWith("Stmt") && key[0] === key[0]!.toUpperCase())) {
      return classifyNode(node, restrictFunctions);
    }
  }
  const children = Array.isArray(value) ? value : Object.values(value);
  return children.reduce<StatementClass>(
    (result, child) => stricterClass(result, classifyChildren(child, restrictFunctions)),
    "read",
  );
}

function classifyNode(node: Node, restrictFunctions = true): StatementClass {
  if ("ExplainStmt" in node) {
    return explainExecutes(node.ExplainStmt)
      ? node.ExplainStmt.query
        ? classifyNode(node.ExplainStmt.query, restrictFunctions)
        : "unknown"
      : "read";
  }
  if ("SelectStmt" in node) {
    const { larg, rarg, ...select } = node.SelectStmt;
    const baseClass: StatementClass = select.intoClause
      ? "ddl"
      : restrictFunctions && select.lockingClause?.length
        ? "dml"
        : "read";
    let result = stricterClass(baseClass, classifyChildren(select, restrictFunctions));
    for (const branch of [larg, rarg]) {
      if (branch) result = stricterClass(result, classifyNode({ SelectStmt: branch }, restrictFunctions));
    }
    return result;
  }
  if ("VariableShowStmt" in node) return "read";
  if ("InsertStmt" in node || "UpdateStmt" in node || "DeleteStmt" in node || "MergeStmt" in node) {
    return stricterClass("dml", classifyChildren(Object.values(node), restrictFunctions));
  }
  if ("GrantStmt" in node || "GrantRoleStmt" in node) return "admin";
  if (Object.keys(node).some((key) => ddlNodes.has(key))) return "ddl";
  return "unknown";
}

async function classifyText(sql: string): Promise<StatementClass | null> {
  const parsed = await parsePostgresSQL(sql);
  if (!parsed) return "unknown";
  if (!parsed.stmts?.length) return null;
  return parsed.stmts.reduce<StatementClass>(
    (result, raw) => stricterClass(result, raw.stmt ? classifyNode(raw.stmt) : "unknown"),
    "read",
  );
}

export async function classifyPostgresSQL(sql: string): Promise<StatementClass> {
  const whole = await classifyText(sql);
  if (whole === null) return "unknown";
  let result = whole;
  for (const piece of splitSQLStatements(sql, "postgres")) {
    if (piece === sql) continue;
    result = stricterClass(result, (await classifyText(piece)) ?? "read");
  }
  return result;
}

export async function postgresSyntaxError(sql: string): Promise<string | null> {
  if (!sql.trim()) return null;
  const whole = await parsePostgresSQLWithError(sql);
  if ("error" in whole) {
    const position = whole.error.sqlDetails?.cursorPosition ?? 0;
    return position > 0 ? `${whole.error.message} (position ${position + 1})` : whole.error.message;
  }
  for (const piece of splitSQLStatements(sql, "postgres")) {
    if (piece === sql) continue;
    const outcome = await parsePostgresSQLWithError(piece);
    if ("error" in outcome) return outcome.error.message;
  }
  return null;
}

export async function isPostgresSelect(sql: string): Promise<boolean | null> {
  if (!sql.trim()) return false;
  const outcome = await parsePostgresSQLWithError(sql);
  if ("error" in outcome) return null;
  const { stmts } = outcome.parsed;
  const node = stmts?.length === 1 ? stmts[0]!.stmt : undefined;
  return !!node && "SelectStmt" in node && classifyNode(node, false) === "read";
}
