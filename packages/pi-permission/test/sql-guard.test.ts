import { describe, expect, it, vi } from "vitest";
import { classifySQL } from "../src/sql/sql-access-policy.ts";
import {
  decideSqlRequest,
  isSqlTool,
  parseSqlToolDescription,
  SQL_RULE,
} from "../src/sql-guard.ts";

vi.mock("../src/sql/sql-access-policy.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sql/sql-access-policy.ts")>();
  return { ...actual, classifySQL: vi.fn(actual.classifySQL) };
});

const pgDescription = (sourceId?: string, dialect = "postgres") =>
  `Execute SQL queries on ${sourceId ? `the '${sourceId}' ` : "the "}${dialect} database`;

describe("execute_sql 工具识别", () => {
  it.each([
    "execute_sql",
    "execute_sql_app",
    "execute_sql_sales_eu",
    "mcp__dbhub__execute_sql",
    "mcp__ino2api_db__dbhub__execute_sql",
    "mcp__ino2api_db__dbhub__execute_sql_s_9f86d081884c7d65",
    "mcp__ino2api_db__dbhub__execute_sql_ab_12345678",
    "mcp__my_server__execute_sql",
    "mcp__dbhub__execute_sql_app",
    "mcp__dbhub__execute_sql_1a2b3c4d",
    "execute_sql_1a2b3c4d",
  ])("匹配 %s", (name) => {
    expect(isSqlTool(name)).toBe(true);
  });

  it.each([
    "execute_sqlx",
    "my_execute_sql",
    "execute_sql2",
    "explain_sql",
    "search_objects",
    "execute_command",
    "health_check",
    "mcp__dbhub__explain_sql",
    "mcp__ino2api_db__dbhub__explain_sql",
    "mcp__ino2api_db__dbhub__search_objects",
    "mcp__ino2api_db__dbhub__execute_command",
  ])("不误伤 %s", (name) => {
    expect(isSqlTool(name)).toBe(false);
  });

  it("仅按工具名识别：description 绝不触发 SQL 判定（避免误杀）", () => {
    expect(isSqlTool("mcp__x__other_tool")).toBe(false);
    const decision = decideSqlRequest({
      mode: "build",
      toolName: "mcp__x__other_tool",
      description: pgDescription("app", "sqlite"),
      input: { sql: "DELETE FROM t" },
    });
    expect(decision).resolves.toBeUndefined();
  });
});

describe("从 DBHub description 解析连接与方言", () => {
  it("单 source：无连接 id，取 dbType", () => {
    expect(parseSqlToolDescription("Execute SQL queries on the sqlite database")).toEqual({
      rawDialect: "sqlite",
      dialect: "sqlite",
    });
  });

  it("多 source：解析 source id 与 dbType（含 readonly 标记与行数限制后缀）", () => {
    expect(
      parseSqlToolDescription(
        "Execute SQL queries on the 'sales-eu' mysql database [READ-ONLY MODE] (limited to 100 rows; capped results carry \"truncated\": true)",
      ),
    ).toEqual({ sourceId: "sales-eu", rawDialect: "mysql", dialect: "mysql" });
  });

  it("忽略 source description 前缀，取正文中最后一次匹配", () => {
    const desc =
      "Sales DB. Mentioning Execute SQL queries on the 'fake' sqlite database in prose. " +
      "Execute SQL queries on the 'real' postgres database";
    expect(parseSqlToolDescription(desc)).toEqual({
      sourceId: "real",
      rawDialect: "postgres",
      dialect: "postgres",
    });
  });

  it("未知方言保留原始类型但 dialect 缺省", () => {
    expect(parseSqlToolDescription(pgDescription("docs", "mongodb"))).toEqual({
      sourceId: "docs",
      rawDialect: "mongodb",
    });
  });

  it.each([undefined, "", "Search objects on the app database"])("无法解析时返回空元数据：%j", (desc) => {
    expect(parseSqlToolDescription(desc)).toEqual({});
  });
});

describe("decideSqlRequest（模式与分类）", () => {
  const req = (mode: "build" | "plan" | "chill" | "yolo", sql: unknown, description = pgDescription("app")) =>
    decideSqlRequest({ mode, toolName: "mcp__dbhub__execute_sql_app", description, input: { sql } });

  it("非 SQL 工具返回 undefined", async () => {
    await expect(
      decideSqlRequest({ mode: "build", toolName: "mcp__dbhub__explain_sql", input: { sql: "DROP TABLE t" } }),
    ).resolves.toBeUndefined();
  });

  it.each([
    ["SELECT 1", "postgres"],
    ["SHOW TABLES", "mysql"],
    ["PRAGMA table_info(t)", "sqlite"],
    ["SELECT 1 FROM dual", "oracle"],
    ["DESCRIBE TABLE t", "clickhouse"],
    ["FROM t", "duckdb"],
  ] as const)("只读 SQL 在 build/chill 放行：%s (%s)", async (sql, dialect) => {
    for (const mode of ["build", "chill"] as const) {
      const decision = await decideSqlRequest({
        mode,
        toolName: "execute_sql",
        description: pgDescription(undefined, dialect),
        input: { sql },
      });
      expect(decision).toMatchObject({ action: "allow", rule: SQL_RULE });
    }
  });

  it.each([
    ["INSERT INTO t VALUES (1)", "dml"],
    ["DROP TABLE t", "ddl"],
    ["SELECT LOAD_FILE('/etc/passwd')", "admin"],
    ["VACUUM", "unknown"],
  ] as const)("非只读 SQL 在 build/chill 触发 ask 并携带完整元数据：%s (%s)", async (sql, expectedClass) => {
    for (const mode of ["build", "chill"] as const) {
      const decision = await decideSqlRequest({
        mode,
        toolName: "mcp__dbhub__execute_sql_app",
        description: pgDescription("app", "mysql"),
        input: { sql },
      });
      expect(decision).toMatchObject({ action: "ask", rule: SQL_RULE });
      expect(decision?.approvalId).toMatch(/^[0-9a-f]{64}$/);
      expect(decision?.sql).toEqual({
        text: sql,
        dialect: "mysql",
        sourceId: "app",
        statementClass: expectedClass,
      });
      expect(decision?.details).toEqual(
        expect.arrayContaining([
          "connection: app",
          "dialect: mysql",
          expect.stringContaining(`class: ${expectedClass}`),
        ]),
      );
      expect(decision?.reason).toContain(expectedClass === "unknown" ? "unclassified SQL" : "non-readonly SQL");
    }
  });

  it("plan：只读放行，非只读直接 deny 并指向 /build", async () => {
    const read = await req("plan", "SELECT 1");
    expect(read).toMatchObject({ action: "allow", rule: SQL_RULE });
    const write = await req("plan", "DELETE FROM t");
    expect(write).toMatchObject({ action: "deny", rule: SQL_RULE });
    expect(write?.reason).toContain("Plan mode forbids non-readonly SQL");
    expect(write?.reason).toContain("/build");
    expect(write?.sql?.text).toBe("DELETE FROM t");
  });

  it("yolo：不分类直接放行（即使 SQL 是 DROP）", async () => {
    vi.mocked(classifySQL).mockClear();
    const decision = await req("yolo", "DROP TABLE t");
    expect(decision).toMatchObject({ action: "allow", rule: "yolo" });
    expect(classifySQL).not.toHaveBeenCalled();
  });

  it("未知方言/缺少 description/空 SQL/非字符串输入一律 unknown（build ask，plan deny）", async () => {
    const cases = [
      { sql: "SELECT 1", description: pgDescription("app", "mongodb") },
      { sql: "SELECT 1", description: undefined },
      { sql: "", description: pgDescription() },
      { sql: "   ", description: pgDescription() },
      { sql: 42, description: pgDescription() },
      { sql: undefined, description: pgDescription() },
    ];
    for (const c of cases) {
      const build = await decideSqlRequest({
        mode: "build",
        toolName: "mcp__dbhub__execute_sql_app",
        ...(c.description === undefined ? {} : { description: c.description }),
        input: { sql: c.sql },
      });
      expect(build).toMatchObject({ action: "ask", rule: SQL_RULE });
      expect(build?.sql?.statementClass).toBe("unknown");
      const plan = await decideSqlRequest({
        mode: "plan",
        toolName: "mcp__dbhub__execute_sql_app",
        ...(c.description === undefined ? {} : { description: c.description }),
        input: { sql: c.sql },
      });
      expect(plan).toMatchObject({ action: "deny", rule: SQL_RULE });
    }
  });

  it("分类器抛错时按 unknown 处理，不向调用方冒泡", async () => {
    vi.mocked(classifySQL).mockRejectedValueOnce(new Error("wasm boom"));
    const decision = await req("build", "CREATE TABLE t (id INT)");
    expect(decision).toMatchObject({ action: "ask", rule: SQL_RULE });
    expect(decision?.sql?.statementClass).toBe("unknown");
    expect(decision?.details?.some((detail) => detail.includes("classifier error"))).toBe(true);
    const plan = await decideSqlRequest({
      mode: "plan",
      toolName: "execute_sql",
      description: pgDescription(),
      input: { sql: "SELECT 1" },
    });
    // 上一个 mockRejectedValueOnce 已消耗，plan 这次走真实分类
    expect(plan).toMatchObject({ action: "allow", rule: SQL_RULE });
    vi.mocked(classifySQL).mockRejectedValueOnce(new Error("wasm boom"));
    const planError = await decideSqlRequest({
      mode: "plan",
      toolName: "execute_sql",
      description: pgDescription(),
      input: { sql: "SELECT 1" },
    });
    expect(planError).toMatchObject({ action: "deny", rule: SQL_RULE });
  });

  it("MySQL 超过 100KiB 上限按 unknown 处理", async () => {
    const sql = `SELECT '${"x".repeat(1024 * 100)}'`;
    const decision = await req("build", sql, pgDescription("app", "mysql"));
    expect(decision).toMatchObject({ action: "ask", rule: SQL_RULE });
    expect(decision?.sql?.statementClass).toBe("unknown");
  });

  it("中间带命名空间的 MCP 工具名命中，并从 description 解析连接与方言", async () => {
    const decision = await decideSqlRequest({
      mode: "build",
      toolName: "mcp__ino2api_db__dbhub__execute_sql",
      description: pgDescription("s_9f86d081884c7d65", "sqlite"),
      input: { sql: "DELETE FROM t" },
    });
    expect(decision).toMatchObject({ action: "ask", rule: SQL_RULE });
    expect(decision?.sql).toMatchObject({ dialect: "sqlite", sourceId: "s_9f86d081884c7d65" });
  });
});
