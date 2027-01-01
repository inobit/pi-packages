import type { SqlDialect } from "./types.ts";
import { classifyByKeywords } from "./allowed-keywords.ts";
import { classifyMySQL, isOmniDialect, MAX_MYSQL_BYTES } from "./mysql-sql.ts";
import { OmniError } from "./omni-runtime.ts";
import { classifyPostgresSQL } from "./postgres-sql.ts";
import { dropCommentOnlyStatements, splitSQLStatementVariants } from "./sql-parser.ts";
import { stricterClass, type StatementClass } from "./statement-class.ts";

/** Check every statement the connector could send under any supported quoting mode. */
export async function classifySQL(sql: string, dialect: SqlDialect): Promise<StatementClass> {
  if (dialect === "postgres") return classifyPostgresSQL(sql);
  if (isOmniDialect(dialect)) return classifyMySQL(sql, dialect);

  let result: StatementClass = "read";
  for (const statements of splitSQLStatementVariants(sql, dialect)) {
    for (const statement of dropCommentOnlyStatements(statements, dialect)) {
      result = stricterClass(result, classifyByKeywords(statement, dialect));
      if (result === "unknown") return result;
    }
  }
  return result;
}

/** Writable tools pass SQL through without parsing it or applying parser limits. */
export async function isSqlAllowed(
  sql: string,
  dialect: SqlDialect,
  readonly: boolean | undefined,
): Promise<boolean> {
  if (readonly !== true) return true;
  if (isOmniDialect(dialect) && Buffer.byteLength(sql) > MAX_MYSQL_BYTES) {
    throw new OmniError("Read-only SQL exceeds 100 KiB (102,400 UTF-8 bytes).", "INVALID_INPUT");
  }
  return (await classifySQL(sql, dialect)) === "read";
}
