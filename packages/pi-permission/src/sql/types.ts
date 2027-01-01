export type SqlDialect =
  | "postgres"
  | "mysql"
  | "mariadb"
  | "sqlserver"
  | "sqlite"
  | "oracle"
  | "clickhouse"
  | "duckdb";

export const SQL_DIALECTS: readonly SqlDialect[] = [
  "postgres",
  "mysql",
  "mariadb",
  "sqlserver",
  "sqlite",
  "oracle",
  "clickhouse",
  "duckdb",
];

export function isSqlDialect(value: unknown): value is SqlDialect {
  return typeof value === "string" && (SQL_DIALECTS as readonly string[]).includes(value);
}
