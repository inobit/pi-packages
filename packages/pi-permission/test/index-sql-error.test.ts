import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/sql/sql-access-policy.ts", () => ({
  classifySQL: async () => {
    throw new Error("classifier exploded");
  },
  isSqlAllowed: async () => {
    throw new Error("classifier exploded");
  },
}));

import factory from "../src/index.ts";

function makeCtx(dir: string, overrides: Record<string, unknown> = {}) {
  const ui: Record<string, unknown> = {
    notify: () => {},
    setStatus: () => {},
    select: async () => "n: 拒绝",
    input: async () => undefined,
  };
  return {
    cwd: dir,
    hasUI: false,
    mode: "print" as const,
    isProjectTrusted: () => false,
    ui,
    sessionManager: { getSessionId: () => "sql-error-session" },
    ...overrides,
  };
}

function makePi(dir: string) {
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  return {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, opts);
    },
    registerShortcut: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    getAllTools: () => [
      { name: "mcp__dbhub__execute_sql_app", description: "Execute SQL queries on the 'app' postgres database" },
    ],
    commands,
    emit: async (event: string, payload: unknown, ctx: unknown) => {
      let result: unknown;
      for (const handler of handlers.get(event) ?? []) {
        result = await handler(payload, ctx);
        if ((result as { block?: boolean } | undefined)?.block) return result;
      }
      return result;
    },
  };
}

describe("SQL 分类器异常不得触发外层 FR-7 fail-open", () => {
  it("build：分类器抛错 → 进入确认（无 UI 时默认拒绝）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-sql-error-"));
    process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-agent-"));
    const pi = makePi(dir);
    factory(pi as never);
    const result = (await pi.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "e1",
        toolName: "mcp__dbhub__execute_sql_app",
        input: { sql: "SELECT 1" },
      },
      makeCtx(dir),
    )) as { block: boolean; reason: string; terminate: boolean };
    expect(result).toMatchObject({ block: true, terminate: false });
    expect(result.reason).toContain("unclassified SQL requires confirmation");
    expect(result.reason).not.toContain("read-only SQL allowed");
  });

  it("plan：分类器抛错 → 直接 deny", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-sql-error-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir);
    await pi.commands.get("plan")!.handler("", ctx);
    const result = (await pi.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "e2",
        toolName: "mcp__dbhub__execute_sql_app",
        input: { sql: "SELECT 1" },
      },
      ctx,
    )) as { block: boolean; reason: string; terminate: boolean };
    expect(result).toMatchObject({ block: true, terminate: false });
    expect(result.reason).toContain("Plan mode forbids non-readonly SQL");
  });
});
