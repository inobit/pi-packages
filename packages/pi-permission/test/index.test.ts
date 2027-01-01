import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import factory from "../src/index.ts";

type EventHandler = (event: unknown, ctx: unknown) => unknown;

// 测试隔离：factory 在运行时经 getAgentDir() 读取真实全局配置
//（`~/.pi/agent/extensions/pi-permission/config.json`，本机可能设了 `defaultMode: "chill"` 之类），
// 会污染“默认 build”的用例假设；同时审计日志也会写进真实 log 目录。
// 指向空临时目录后全局层不存在，全部回退内置默认，且日志落临时目录。
process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-agent-"));

function makeCtx(cwd: string, overrides: Record<string, unknown> = {}) {
  const ui: Record<string, unknown> = {
    notify: () => {},
    setStatus: () => {},
    confirm: async () => true,
    select: async () => "n: 拒绝",
    input: async () => undefined,
  };
  return {
    cwd,
    hasUI: false,
    mode: "print" as const,
    isProjectTrusted: () => false,
    ui,
    sessionManager: { getSessionId: () => "test-session" },
    ...overrides,
  };
}

const fakeTheme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };
const fakeTui = { terminal: { rows: 40 }, requestRender: () => {} };

interface DialogComponent {
  handleInput(data: string): void;
  render?(width: number): string[];
  invalidate?(): void;
}

/** 模拟 ctx.ui.custom：每次弹窗按给定按键序列驱动，返回调用次数计数。 */
function customDialog(sequences: string[][]): { fn: (factory: never) => Promise<unknown>; calls: () => number } {
  let call = 0;
  const fn = async (factory: (tui: never, theme: never, kb: never, done: (r: unknown) => void) => DialogComponent) => {
    const keys = sequences[Math.min(call, sequences.length - 1)] ?? [];
    call++;
    return await new Promise((resolve) => {
      let settled = false;
      const done = (value: unknown) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const comp = factory(fakeTui as never, fakeTheme as never, {} as never, done);
      comp.render?.(80);
      for (const key of keys) {
        if (settled) break;
        comp.handleInput(key);
      }
    });
  };
  return { fn: fn as never, calls: () => call };
}

function makePi(cwd: string) {
  const handlers = new Map<string, EventHandler[]>();
  const commands = new Map<string, { description: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
  const shortcuts = new Map<string, { description: string; handler: (ctx: unknown) => Promise<void> }>();
  let activeTools: string[] = [];
  return {
    on: (event: string, handler: EventHandler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand: (name: string, opts: { description: string; handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, opts);
    },
    registerShortcut: (shortcut: string, opts: { description: string; handler: (ctx: unknown) => Promise<void> }) => {
      shortcuts.set(shortcut, opts);
    },
    getActiveTools: () => activeTools,
    setActiveTools: (tools: string[]) => {
      activeTools = tools;
    },
    getAllTools: () => [
      { name: "read" },
      { name: "grep" },
      { name: "find" },
      { name: "ls" },
      { name: "write" },
      { name: "edit" },
      { name: "bash" },
      { name: "web_search" },
      { name: "agent-browser" },
    ],
    emit: async (event: string, payload: unknown, ctx: unknown) => {
      let result: unknown;
      for (const h of handlers.get(event) ?? []) {
        result = await h(payload, ctx);
        const r = result as { block?: boolean } | undefined;
        if (r?.block) return result;
      }
      return result;
    },
    handlers,
    commands,
    shortcuts,
  };
}

describe("index.ts 工厂装配", () => {
  it("注册 /plan 与 /build 命令", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    expect(pi.commands.has("plan")).toBe(true);
    expect(pi.commands.has("build")).toBe(true);
  });

  it("注册 Alt+P 快捷键按 plan → build → chill 循环", async () => {
    // 用固定非 trusted 路径：mkdtemp 落在 os.tmpdir() 下天然 trusted，plan 会把写当 scratch 放行，测不出 deny
    const dir = "/proj-index-toggle";
    const pi = makePi(dir);
    factory(pi as never);
    expect(pi.shortcuts.has("alt+p")).toBe(true);

    const ctx = makeCtx(dir);
    const toggle = pi.shortcuts.get("alt+p")!;
    const writeCall = {
      type: "tool_call",
      toolCallId: "1",
      toolName: "write",
      input: { path: "x" },
    };

    // 默认 build：Alt+P 进入 chill（写仍放行，非敏感即 allow）
    await toggle.handler(ctx as never);
    const chillAllowed = await pi.emit("tool_call", writeCall as never, makeCtx(dir));
    expect(chillAllowed).toBeUndefined();

    // 再按 Alt+P 进入只读 plan，写工具被拒绝
    await toggle.handler(ctx as never);
    const denied = await pi.emit("tool_call", writeCall as never, makeCtx(dir));
    expect(denied).toMatchObject({ block: true });

    // 再按 Alt+P 回到 build，写工具恢复放行
    await toggle.handler(ctx as never);
    const allowed = await pi.emit("tool_call", writeCall as never, makeCtx(dir));
    expect(allowed).toBeUndefined();
  });

  it("订阅 tool_call 与 before_agent_start", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    expect(pi.handlers.has("tool_call")).toBe(true);
    expect(pi.handlers.has("before_agent_start")).toBe(true);
  });

  it("bash 危险命令被拦截（build 模式）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const event = {
      type: "tool_call",
      toolCallId: "1",
      toolName: "bash",
      input: { command: "rm -rf /tmp/evil" },
    };
    const result = await pi.emit("tool_call", event, makeCtx(dir));
    expect(result).toMatchObject({ block: true });
    expect(String((result as { reason?: string }).reason)).toContain("dangerous operation requires confirmation");
  });

  it("高频只读命令放行", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const event = {
      type: "tool_call",
      toolCallId: "1",
      toolName: "bash",
      input: { command: "git status" },
    };
    const result = await pi.emit("tool_call", event, makeCtx(dir));
    expect(result).toBeUndefined();
  });

  it("写工具在 plan 模式：trusted 区放行（scratch），跨域静默拒绝", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir);
    // 先切换到 plan
    const planCmd = pi.commands.get("plan")!;
    await planCmd.handler("", ctx as never);
    // trusted 区（tmpdir）scratch 写 → 放行（新模型：W 类目标可枚举且在信任域内）
    const okEvent = {
      type: "tool_call",
      toolCallId: "2",
      toolName: "write",
      input: { path: path.join(dir, "x.txt"), content: "x" },
    };
    const ok = await pi.emit("tool_call", okEvent, ctx) as { block?: boolean };
    expect(ok?.block ?? false).toBe(false);
    // 跨域写 → 静默 deny
    const denyEvent = {
      type: "tool_call",
      toolCallId: "3",
      toolName: "write",
      input: { path: "/outside/x.txt", content: "x" },
    };
    const result = await pi.emit("tool_call", denyEvent, ctx) as { block: boolean; reason: string; terminate?: boolean };
    expect(result).toMatchObject({ block: true });
    expect(result.terminate).toBe(false);
    expect(result.reason).toContain("forbids writes outside trusted paths");
  });

  it("plan 模式注入只读系统提示", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir);
    await pi.commands.get("plan")!.handler("", ctx as never);
    const result = await pi.emit(
      "before_agent_start",
      { type: "before_agent_start", prompt: "hi", systemPrompt: "BASE", systemPromptOptions: {} },
      ctx,
    );
    expect(result).toMatchObject({ systemPrompt: expect.stringContaining("PLAN mode — read-only") });
  });

  it("plan→build 切换后首个 turn 注入 build 公告，随后 build 常态不注入", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir);
    const event = { type: "before_agent_start", prompt: "hi", systemPrompt: "BASE", systemPromptOptions: {} };

    // 从未 plan：build 常态首个 turn 不注入
    expect(await pi.emit("before_agent_start", event, ctx)).toBeUndefined();

    // 进入 plan：注入只读提示
    await pi.commands.get("plan")!.handler("", ctx as never);
    const planTurn = await pi.emit("before_agent_start", event, ctx);
    expect(planTurn).toMatchObject({ systemPrompt: expect.stringContaining("PLAN mode — read-only") });

    // 切回 build：首个 turn 注入 build 公告（显式撤销只读约束）
    await pi.commands.get("build")!.handler("", ctx as never);
    const firstBuild = await pi.emit("before_agent_start", event, ctx);
    expect(firstBuild).toMatchObject({
      systemPrompt: expect.stringContaining("Plan mode off. Normal permission checks restored."),
    });

    // build 常态：再次 turn 不注入（单次公告，无累积）
    expect(await pi.emit("before_agent_start", event, ctx)).toBeUndefined();
  });

  it("plan→chill 注入 build 公告（只读纠正），build/yolo→chill 零注入", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir);
    const event = { type: "before_agent_start", prompt: "hi", systemPrompt: "BASE", systemPromptOptions: {} };

    // build 首轮不注入
    expect(await pi.emit("before_agent_start", event, ctx)).toBeUndefined();

    // 进入 plan：注入只读提示
    await pi.commands.get("plan")!.handler("", ctx as never);
    expect(await pi.emit("before_agent_start", event, ctx)).toMatchObject({
      systemPrompt: expect.stringContaining("PLAN mode — read-only"),
    });

    // plan→chill：复用只读纠正公告
    await pi.commands.get("chill")!.handler("", ctx as never);
    expect(await pi.emit("before_agent_start", event, ctx)).toMatchObject({
      systemPrompt: expect.stringContaining("Plan mode off. Normal permission checks restored."),
    });

    // chill 驻留零注入
    expect(await pi.emit("before_agent_start", event, ctx)).toBeUndefined();

    // chill→build 注入 build 公告；驻留后 build→chill 仍零注入
    await pi.commands.get("build")!.handler("", ctx as never);
    expect(await pi.emit("before_agent_start", event, ctx)).toMatchObject({
      systemPrompt: expect.stringContaining("Plan mode off. Normal permission checks restored."),
    });
    expect(await pi.emit("before_agent_start", event, ctx)).toBeUndefined();
    await pi.commands.get("chill")!.handler("", ctx as never);
    expect(await pi.emit("before_agent_start", event, ctx)).toBeUndefined();
  });

  it("yolo→chill 零注入（仅 plan 切出时复用只读纠正公告）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const event = { type: "before_agent_start", prompt: "hi", systemPrompt: "BASE", systemPromptOptions: {} };
    const ctxYolo = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, select: async () => "y: confirm yolo", setStatus: () => {} } });
    expect(await pi.emit("before_agent_start", event, ctxYolo)).toBeUndefined();
    await pi.commands.get("yolo")!.handler("", ctxYolo as never);
    expect(await pi.emit("before_agent_start", event, ctxYolo)).toMatchObject({
      systemPrompt: expect.stringContaining("Yolo on: prompts bypassed"),
    });
    // yolo→chill：无 chill 切入公告
    await pi.commands.get("chill")!.handler("", ctxYolo as never);
    expect(await pi.emit("before_agent_start", event, ctxYolo)).toBeUndefined();
  });

  it("isToolCallEventType 类型收窄可用", () => {
    const event = { type: "tool_call", toolCallId: "3", toolName: "bash", input: { command: "ls" } };
    expect(isToolCallEventType("bash", event as never)).toBe(true);
  });

  it("exec_command 别名按 bash 规则判定（NFR-4）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const blocked = await pi.emit("tool_call", {
      type: "tool_call",
      toolCallId: "4",
      toolName: "exec_command",
      input: { command: "git push" },
    }, makeCtx(dir));
    expect(blocked).toMatchObject({ block: true });
    const allowed = await pi.emit("tool_call", {
      type: "tool_call",
      toolCallId: "5",
      toolName: "exec_command",
      input: { command: "git status" },
    }, makeCtx(dir));
    expect(allowed).toBeUndefined();
  });

  it("会话启动时初始化状态栏显示当前模式（默认 build）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const statuses = new Map<string, string>();
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir, {
      ui: { notify: () => {}, setStatus: (k: string, v: string | undefined) => statuses.set(k, v ?? "") },
    });
    await pi.emit("session_start", { type: "session_start" }, ctx);
    expect(statuses.get("pi-permission-mode")).toBe("Build");
    // /plan 后更新为 Plan
    await pi.commands.get("plan")!.handler("", ctx as never);
    expect(statuses.get("pi-permission-mode")).toBe("Plan");
  });

  it("注册 /readonly-tools 命令", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    expect(pi.commands.has("readonly-tools")).toBe(true);
  });

  it("/readonly-tools 保存到 session（内存生效）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: () => {},
        select: async () => "session: current session only (memory)",
        custom: async () => ({ selected: ["read", "grep", "find", "ls", "web_search"], done: true }),
      },
    });
    await pi.commands.get("readonly-tools")!.handler("", ctx as never);
    // session 生效：web_search 加入 readonlyTools 后 plan 下放行
    const result = await pi.emit("tool_call", {
      type: "tool_call",
      toolCallId: "10",
      toolName: "web_search",
      input: { q: "x" },
    }, makeCtx(dir, { hasUI: false }));
    expect(result).toBeUndefined();
  });

  it("/readonly-tools 保存到全局 config.json（只写本层增量，内置/其他层锁定）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const globalPath = path.join(dir, "extensions", "pi-permission", "config.json");
    const { registerToolsCommand } = await import("../src/tools.ts");
    const { BUILTIN_READONLY_TOOLS } = await import("../src/config.ts");
    const pi = makePi(dir);
    registerToolsCommand(pi as never, {
      getConfig: () => ({ readonlyTools: [...BUILTIN_READONLY_TOOLS, "web_search"] } as never),
      setSessionTools: () => {},
      getSessionTools: () => [],
      globalConfigPath: () => globalPath,
      readGlobalConfig: () => ({}),
      projectConfigPath: (cwd) => path.join(cwd, ".pi", "extensions", "pi-permission", "config.json"),
      readProjectConfig: () => ({}),
      isTrusted: () => true,
      invalidateConfig: () => {},
    });
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: () => {},
        select: async () => "global: user-wide config.json",
        custom: async () => ({ selected: [...BUILTIN_READONLY_TOOLS, "web_search", "agent-browser"], done: true }),
      },
    });
    await pi.commands.get("readonly-tools")!.handler("", ctx as never);
    // 全局配置只写非锁定部分（web_search 是已生效但仍属可编辑增量）
    const written = JSON.parse(fs.readFileSync(globalPath, "utf8")) as { readonlyTools?: string[] };
    expect(written.readonlyTools).toEqual(["web_search", "agent-browser"]);
  });

  it("/readonly-tools project 级保存到项目 .pi/extensions（需 trusted）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const projectPath = path.join(dir, ".pi", "extensions", "pi-permission", "config.json");
    const { registerToolsCommand } = await import("../src/tools.ts");
    const { BUILTIN_READONLY_TOOLS } = await import("../src/config.ts");
    const pi = makePi(dir);
    registerToolsCommand(pi as never, {
      getConfig: () => ({ readonlyTools: [...BUILTIN_READONLY_TOOLS] } as never),
      setSessionTools: () => {},
      getSessionTools: () => [],
      globalConfigPath: () => path.join(dir, "g.json"),
      readGlobalConfig: () => ({}),
      projectConfigPath: (cwd) => projectPath,
      readProjectConfig: () => ({}),
      isTrusted: () => true,
      invalidateConfig: () => {},
    });
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: () => {},
        select: async () => "project: this project (.pi/extensions/pi-permission/config.json)",
        custom: async () => ({ selected: [...BUILTIN_READONLY_TOOLS, "p_tool"], done: true }),
      },
    });
    await pi.commands.get("readonly-tools")!.handler("", ctx as never);
    const written = JSON.parse(fs.readFileSync(projectPath, "utf8")) as { readonlyTools?: string[] };
    expect(written.readonlyTools).toEqual(["p_tool"]);
  });

  it("/readonly-tools project 级未信任拒绝写入", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const projectPath = path.join(dir, ".pi", "extensions", "pi-permission", "config.json");
    const { registerToolsCommand } = await import("../src/tools.ts");
    const { BUILTIN_READONLY_TOOLS } = await import("../src/config.ts");
    const pi = makePi(dir);
    registerToolsCommand(pi as never, {
      getConfig: () => ({ readonlyTools: [...BUILTIN_READONLY_TOOLS] } as never),
      setSessionTools: () => {},
      getSessionTools: () => [],
      globalConfigPath: () => path.join(dir, "g.json"),
      readGlobalConfig: () => ({}),
      projectConfigPath: (cwd) => projectPath,
      readProjectConfig: () => ({}),
      isTrusted: () => false,
      invalidateConfig: () => {},
    });
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: () => {},
        select: async () => "project: this project (.pi/extensions/pi-permission/config.json)",
        custom: async () => ({ selected: ["read", "grep", "find", "ls", "p_tool"], done: true }),
      },
    });
    await pi.commands.get("readonly-tools")!.handler("", ctx as never);
    expect(fs.existsSync(projectPath)).toBe(false);
  });

  it("/readonly-tools 取消不写文件", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const globalPath = path.join(dir, "extensions", "pi-permission", "config.json");
    const { registerToolsCommand } = await import("../src/tools.ts");
    const { BUILTIN_READONLY_TOOLS } = await import("../src/config.ts");
    const pi = makePi(dir);
    registerToolsCommand(pi as never, {
      getConfig: () => ({ readonlyTools: [...BUILTIN_READONLY_TOOLS] } as never),
      setSessionTools: () => {},
      getSessionTools: () => [],
      globalConfigPath: () => globalPath,
      readGlobalConfig: () => ({}),
      projectConfigPath: (cwd) => path.join(cwd, ".pi", "extensions", "pi-permission", "config.json"),
      readProjectConfig: () => ({}),
      isTrusted: () => true,
      invalidateConfig: () => {},
    });
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: () => {},
        select: async () => "cancel",
        custom: async () => ({ selected: [], done: false }),
      },
    });
    await pi.commands.get("readonly-tools")!.handler("", ctx as never);
    expect(fs.existsSync(globalPath)).toBe(false);
  });

  it("ask 弹窗被拒后给模型明确「已拒绝、勿重试」反馈（terminate:false 让模型继续）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, custom: customDialog([["n"]]).fn } });
    const result = await pi.emit("tool_call", {
      type: "tool_call",
      toolCallId: "6",
      toolName: "bash",
      input: { command: "git push" },
    }, ctx) as { block: boolean; reason: string; terminate?: boolean };
    expect(result.block).toBe(true);
    expect(result.terminate).toBe(false);
    expect(result.reason).toMatch(/User declined; do not retry this operation or variants/);
    expect(result.reason).toMatch(/dangerous operation requires confirmation/);
  });

  it("直接 deny 同样带勿重试反馈", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, select: async () => "y: allow once" } });
    // plan 模式下 git commit → 直接 deny（敏感操作）
    await pi.commands.get("plan")!.handler("", ctx as never);
    const result = await pi.emit("tool_call", {
      type: "tool_call",
      toolCallId: "7",
      toolName: "bash",
      input: { command: "git commit" },
    }, ctx) as { block: boolean; reason: string; terminate?: boolean };
    expect(result.block).toBe(true);
    expect(result.terminate).toBe(false);
    expect(result.reason).toMatch(/switch to \/build/);
  });

  it("注册 /yolo 命令且需二次确认", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    expect(pi.commands.has("yolo")).toBe(true);
    // 取消
    const ctxCancel = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, select: async () => "n: cancel", setStatus: () => {} } });
    await pi.commands.get("yolo")!.handler("", ctxCancel as never);
    const statuses = new Map<string, string>();
    const ctx = makeCtx(dir, { ui: { notify: () => {}, select: async () => "n: cancel", setStatus: (k: string, v: string) => statuses.set(k, v) } });
    // 仍为 build（未切入 yolo）
    await pi.emit("session_start", { type: "session_start" }, ctx);
    expect(statuses.get("pi-permission-mode")).toBe("Build");
    // 确认进入 yolo
    const ctxYolo = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, select: async () => "y: confirm yolo", setStatus: (k: string, v: string) => statuses.set(k, v) } });
    await pi.commands.get("yolo")!.handler("", ctxYolo as never);
    expect(statuses.get("pi-permission-mode")).toBe("Yolo");
  });

  it("yolo 首轮注入 Yolo on，驻留零注入，yolo->build 注入 build 公告", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const event = { type: "before_agent_start", prompt: "hi", systemPrompt: "BASE", systemPromptOptions: {} };
    // build 首轮不注入
    expect(await pi.emit("before_agent_start", event, makeCtx(dir))).toBeUndefined();
    // 切 yolo
    const ctxYolo = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, select: async () => "y: confirm yolo", setStatus: () => {} } });
    await pi.commands.get("yolo")!.handler("", ctxYolo as never);
    const firstYolo = await pi.emit("before_agent_start", event, ctxYolo);
    expect(firstYolo).toMatchObject({ systemPrompt: expect.stringContaining("Yolo on: prompts bypassed") });
    // 驻留 yolo 第二轮不注入
    expect(await pi.emit("before_agent_start", event, ctxYolo)).toBeUndefined();
    // 切回 build 首轮注入 build 公告
    await pi.commands.get("build")!.handler("", ctxYolo as never);
    const firstBuild = await pi.emit("before_agent_start", event, ctxYolo);
    expect(firstBuild).toMatchObject({ systemPrompt: expect.stringContaining("Plan mode off. Normal permission checks restored.") });
    // build 常态不注入
    expect(await pi.emit("before_agent_start", event, ctxYolo)).toBeUndefined();
  });

  it("yolo 下敏感文件 deny 且 terminate:false（可继续）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    fs.writeFileSync(path.join(dir, ".env"), "KEY=1");
    const pi = makePi(dir);
    factory(pi as never);
    const ctxYolo = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, select: async () => "y: confirm yolo", setStatus: () => {} } });
    await pi.commands.get("yolo")!.handler("", ctxYolo as never);
    const result = await pi.emit("tool_call", {
      type: "tool_call",
      toolCallId: "y1",
      toolName: "read",
      input: { path: ".env" },
    }, ctxYolo) as { block: boolean; reason: string; terminate?: boolean };
    expect(result.block).toBe(true);
    expect(result.terminate).toBe(false);
    expect(result.reason).toMatch(/Sensitive file/);
    // yolo 下非敏感写放行
    const ok = await pi.emit("tool_call", {
      type: "tool_call",
      toolCallId: "y2",
      toolName: "bash",
      input: { command: "rm -rf /tmp/x" },
    }, ctxYolo);
    expect(ok).toBeUndefined();
  });

  it("yolo 模式状态栏显示 Yolo（error 色）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const statuses = new Map<string, string>();
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, select: async () => "y: confirm yolo", setStatus: (k: string, v: string) => statuses.set(k, v) } });
    await pi.commands.get("yolo")!.handler("", ctx as never);
    expect(statuses.get("pi-permission-mode")).toBe("Yolo");
    // yolo->plan 切换恢复只读工具集语义可在 decision 层验证，此处仅验状态
    await pi.commands.get("plan")!.handler("", ctx as never);
    expect(statuses.get("pi-permission-mode")).toBe("Plan");
  });
});

describe("deny with reason 交互（ask 扩展）", () => {
  it("r: deny with reason 正常提交（FR-3 外部写，terminate:false 让模型继续）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-reason-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: customDialog([["r"]]).fn,
        input: async () => "use placeholder",
        setStatus: () => {},
      },
    });
    // FR-3 外部写 ask
    const result = (await pi.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "r1", toolName: "write", input: { path: "/outside/a.txt", content: "x" } },
      ctx,
    )) as { block: boolean; reason: string; terminate: boolean };
    expect(result.block).toBe(true);
    expect(result.reason).toBe("[pi-permission] User denied: use placeholder");
    expect(result.terminate).toBe(false);
  });

  it("r: deny with reason 完全替换但 terminate 按 FR-1 保持 false", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-reason-"));
    fs.writeFileSync(path.join(dir, ".env"), "KEY=1");
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: customDialog([["r"]]).fn,
        input: async () => "do not use this file",
        setStatus: () => {},
      },
    });
    const result = (await pi.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "r2", toolName: "read", input: { path: ".env" } },
      ctx,
    )) as { block: boolean; reason: string; terminate: boolean };
    expect(result.reason).toBe("[pi-permission] User denied: do not use this file");
    expect(result.terminate).toBe(false);
  });

  it("空输入不提交循环并提示，最终提交有效", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-reason-"));
    const pi = makePi(dir);
    factory(pi as never);
    const notifies: string[] = [];
    let inputCalls = 0;
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: (msg: string) => notifies.push(msg),
        custom: customDialog([["r"]]).fn,
        input: async () => {
          inputCalls++;
          return inputCalls === 1 ? "" : "valid reason";
        },
        setStatus: () => {},
      },
    });
    const result = (await pi.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "r3", toolName: "bash", input: { command: "git push" } },
      ctx,
    )) as { block: boolean; reason: string };
    expect(notifies.some((m) => m.includes("reason cannot be empty"))).toBe(true);
    expect(result.reason).toBe("[pi-permission] User denied: valid reason");
    expect(inputCalls).toBe(2);
  });

  it("input Esc 回到弹窗：r → Esc → n，最终 deny with default", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-reason-"));
    const pi = makePi(dir);
    factory(pi as never);
    const dialog = customDialog([["r"], ["n"]]);
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: dialog.fn,
        input: async () => undefined,
        setStatus: () => {},
      },
    });
    const result = (await pi.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "r4", toolName: "bash", input: { command: "git push" } },
      ctx,
    )) as { block: boolean; reason: string; terminate: boolean };
    expect(dialog.calls()).toBe(2);
    expect(result.reason).toMatch(/User declined; do not retry this operation or variants/);
    expect(result.terminate).toBe(false);
  });

  it("弹窗 Esc 硬终止：返回 Denied by user — stopping 且 terminate:true", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-reason-"));
    fs.writeFileSync(path.join(dir, ".env"), "KEY=1");
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: customDialog([["\x1b"]]).fn,
        input: async () => "should not be called",
        setStatus: () => {},
      },
    });
    // FR-1 默认 terminate:false，但 Esc 硬终止应强制 true
    const result = (await pi.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "r5", toolName: "read", input: { path: ".env" } },
      ctx,
    )) as { block: boolean; reason: string; terminate: boolean };
    expect(result.reason).toBe("[pi-permission] Denied by user — stopping.");
    expect(result.terminate).toBe(true);
  });

  it("hasUI=false 降级：直接 deny with default，不弹 input", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-reason-"));
    const pi = makePi(dir);
    factory(pi as never);
    let inputCalled = false;
    const ctx = makeCtx(dir, {
      hasUI: false,
      ui: {
        notify: () => {},
        custom: async () => {
          throw new Error("custom should not be called without UI");
        },
        input: async () => {
          inputCalled = true;
          return "ignored";
        },
        setStatus: () => {},
      },
    });
    const result = (await pi.emit(
      "tool_call",
      { type: "tool_call", toolCallId: "r6", toolName: "bash", input: { command: "git push" } },
      ctx,
    )) as { block: boolean; reason: string };
    expect(result.block).toBe(true);
    expect(inputCalled).toBe(false);
    expect(result.reason).toMatch(/User declined; do not retry this operation or variants/);
  });

  it("审计截断：超长 customReason 被 capFieldWidths 截断", async () => {
    const { createAuditor } = await import("../src/audit.ts");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-audit-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-audit-cwd-"));
    const auditor = createAuditor({
      base,
      logDir: "logs/pi-permission",
      project: cwd,
      reviewEnabled: true,
      debugEnabled: false,
      maxFieldWidth: 20,
    });
    const long = "a".repeat(100);
    auditor.review({
      mode: "build",
      toolName: "bash",
      rule: "FR-4",
      action: "deny",
      reason: "test",
      sessionId: "s",
      customReason: long,
    });
    const files = fs.readdirSync(path.join(base, "logs/pi-permission", path.basename(cwd)));
    const content = fs.readFileSync(path.join(base, "logs/pi-permission", path.basename(cwd), files[0]!), "utf8");
    const entry = JSON.parse(content.trim().split("\n").at(-1)!);
    expect(entry.customReason.length).toBeLessThan(long.length);
    expect(entry.customReason).toMatch(/\[truncated\]/);
  });
});
describe("FR-10 批准键模式隔离（回归：build 批准不得泄漏到 plan）", () => {
  it("build 下选 s 批准 python3 后，plan 下同程序仍 ask", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir);
    ctx.hasUI = true; // 否则 confirmer 无 UI 降级拒绝，不经过弹窗
    // build 下 FR-10 ask（跨域 X 引用）→ 选 s
    ctx.ui.custom = customDialog([["s"]]).fn;
    const buildEvent = {
      type: "tool_call",
      toolCallId: "b1",
      toolName: "bash",
      input: { command: "python3 ~/smoke-leak.py" },
    };
    await pi.emit("tool_call", buildEvent, ctx);
    // 同会话切 plan 后，同程序 X 命令必须仍然 ask（而非静默放行）
    await pi.commands.get("plan")!.handler("", ctx);
    let asked = false;
    ctx.ui.custom = async (factory: never) => {
      asked = true;
      return await customDialog([["n"]]).fn(factory);
    };
    const planEvent = {
      type: "tool_call",
      toolCallId: "p1",
      toolName: "bash",
      input: { command: "python3 /tmp/smoke-leak.py" },
    };
    await pi.emit("tool_call", planEvent, ctx);
    expect(asked).toBe(true);
  });
});

describe("defaultMode 接线与批准键模式隔离（chill）", () => {
  /** 在临时 agent 根写全局配置并切 PI_CODING_AGENT_DIR，返回还原函数。 */
  const withAgentDir = (config: Record<string, unknown>): (() => void) => {
    const prev = process.env.PI_CODING_AGENT_DIR;
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-agent-"));
    fs.mkdirSync(path.join(agentDir, "extensions", "pi-permission"), { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "extensions", "pi-permission", "config.json"),
      JSON.stringify(config),
    );
    process.env.PI_CODING_AGENT_DIR = agentDir;
    return () => {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    };
  };

  it("defaultMode: chill → 会话启动状态栏 Chill，/build 后变 Build（prev 回退不失真）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const restore = withAgentDir({ defaultMode: "chill" });
    try {
      const statuses = new Map<string, string>();
      const pi = makePi(dir);
      factory(pi as never);
      const ctx = makeCtx(dir, {
        ui: { notify: () => {}, setStatus: (k: string, v: string | undefined) => statuses.set(k, v ?? "") },
      });
      await pi.emit("session_start", { type: "session_start" }, ctx);
      expect(statuses.get("pi-permission-mode")).toBe("Chill");
      await pi.commands.get("build")!.handler("", ctx as never);
      expect(statuses.get("pi-permission-mode")).toBe("Build");
    } finally {
      restore();
    }
  });

  it("FR-4 批准键含模式：chill 批准 rm 后 build 下同程序仍 ask", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const pi = makePi(dir);
    factory(pi as never);
    const ctx = makeCtx(dir, { hasUI: true });
    ctx.ui.custom = customDialog([["s"]]).fn;
    await pi.commands.get("chill")!.handler("", ctx);
    const chillEvent = { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command: "rm -rf /tmp/pi-permission-x" } };
    await pi.emit("tool_call", chillEvent as never, ctx);
    // 同会话切 build：同 critical 程序必须重新 ask（chill 的会话级批准不得泄漏）
    await pi.commands.get("build")!.handler("", ctx);
    let asked = false;
    ctx.ui.custom = async (factory: never) => {
      asked = true;
      return await customDialog([["n"]]).fn(factory);
    };
    await pi.emit("tool_call", { ...chillEvent, toolCallId: "b1" } as never, ctx);
    expect(asked).toBe(true);
  });

  it("FR-1 批准键含模式：chillSensitiveAction=ask 下 chill 批准敏感文件后 build 下仍 ask", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    fs.writeFileSync(path.join(dir, ".env"), "KEY=1");
    const restore = withAgentDir({ chillSensitiveAction: "ask" });
    try {
      const pi = makePi(dir);
      factory(pi as never);
      const ctx = makeCtx(dir, { hasUI: true });
      ctx.ui.custom = customDialog([["s"]]).fn;
      await pi.commands.get("chill")!.handler("", ctx);
      const readEvent = { type: "tool_call", toolCallId: "r1", toolName: "read", input: { path: ".env" } };
      await pi.emit("tool_call", readEvent as never, ctx);
      await pi.commands.get("build")!.handler("", ctx);
      let asked = false;
      ctx.ui.custom = async (factory: never) => {
        asked = true;
        return await customDialog([["n"]]).fn(factory);
      };
      await pi.emit("tool_call", { ...readEvent, toolCallId: "r2" } as never, ctx);
      expect(asked).toBe(true);
    } finally {
      restore();
    }
  });

  it("chill 放行只写 debug 流（review 日志不记录放行）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-factory-"));
    const restore = withAgentDir({ defaultMode: "chill", debugLog: true });
    try {
      const pi = makePi(dir);
      factory(pi as never);
      const ctx = makeCtx(dir, { hasUI: false });
      await pi.emit("session_start", { type: "session_start" }, ctx);
      await pi.emit("tool_call", {
        type: "tool_call",
        toolCallId: "d1",
        toolName: "bash",
        input: { command: "git status" },
      }, ctx);
      const reviewFile = path.join(dir, "logs", "pi-permission", path.basename(dir), "pi-permission-review.jsonl");
      expect(fs.existsSync(reviewFile)).toBe(false);
    } finally {
      restore();
    }
  });
});

describe("execute_sql 拦截集成（FR-11）", () => {
  const SQL_TOOLS = [
    { name: "mcp__dbhub__execute_sql_app", description: "Execute SQL queries on the 'app' postgres database" },
    { name: "execute_sql", description: "Execute SQL queries on the sqlite database" },
    { name: "mcp__dbhub__execute_sql_b", description: "Execute SQL queries on the 'b' mysql database" },
  ];

  function makeSqlPi(dir: string) {
    const pi = makePi(dir);
    pi.getAllTools = () => [
      { name: "read" },
      { name: "write" },
      { name: "bash" },
      ...SQL_TOOLS,
    ];
    factory(pi as never);
    return pi;
  }

  const sqlEvent = (toolName: string, sql: unknown, extra: Record<string, unknown> = {}) => ({
    type: "tool_call",
    toolCallId: "sql-1",
    toolName,
    input: { sql },
    ...extra,
  });

  it("build：只读 SQL 放行（非 code 与 code 嵌套调用）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-sql-"));
    const pi = makeSqlPi(dir);
    const ctx = makeCtx(dir);
    await expect(pi.emit("tool_call", sqlEvent("mcp__dbhub__execute_sql_app", "SELECT * FROM users"), ctx)).resolves.toBeUndefined();
    await expect(
      pi.emit("tool_call", sqlEvent("mcp__dbhub__execute_sql_app", "SELECT 1", { parentToolCallId: "parent-1/0" }), ctx),
    ).resolves.toBeUndefined();
  });

  it("build：非只读 SQL 弹窗，y 放行；n 拒绝且明确不要重试/改写变体；Esc 硬终止", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-sql-"));
    const pi = makeSqlPi(dir);

    const ctxYes = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, custom: customDialog([["y"]]).fn } });
    await expect(
      pi.emit("tool_call", sqlEvent("mcp__dbhub__execute_sql_app", "DELETE FROM users WHERE id = 1"), ctxYes),
    ).resolves.toBeUndefined();

    const ctxNo = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, custom: customDialog([["n"]]).fn } });
    const denied = (await pi.emit(
      "tool_call",
      sqlEvent("mcp__dbhub__execute_sql_app", "DELETE FROM users WHERE id = 1", { parentToolCallId: "parent-2/0" }),
      ctxNo,
    )) as { block: boolean; reason: string; terminate: boolean };
    expect(denied.block).toBe(true);
    expect(denied.terminate).toBe(false);
    expect(denied.reason).toContain("non-readonly SQL requires confirmation");
    expect(denied.reason).toContain("do not retry this SQL or rewritten variants");

    const ctxEsc = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, custom: customDialog([["\x1b"]]).fn } });
    const terminated = (await pi.emit(
      "tool_call",
      sqlEvent("mcp__dbhub__execute_sql_app", "DROP TABLE users", { parentToolCallId: "parent-3/0" }),
      ctxEsc,
    )) as { block: boolean; reason: string; terminate: boolean };
    expect(terminated).toMatchObject({ block: true, terminate: true });
    expect(terminated.reason).toContain("Denied by user — stopping.");
  });

  it("无 UI 环境：非只读 SQL 默认拒绝（不静默放行）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-sql-"));
    const pi = makeSqlPi(dir);
    const result = (await pi.emit(
      "tool_call",
      sqlEvent("mcp__dbhub__execute_sql_app", "INSERT INTO t VALUES (1)"),
      makeCtx(dir, { hasUI: false }),
    )) as { block: boolean; reason: string; terminate: boolean };
    expect(result).toMatchObject({ block: true, terminate: false });
    expect(result.reason).toContain("do not retry this SQL or rewritten variants");
  });

  it("plan：只读放行，非只读直接 deny 不弹窗并指向 /build（含 code 嵌套调用）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-sql-"));
    const pi = makeSqlPi(dir);
    const dialog = customDialog([["y"]]);
    const ctx = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, custom: dialog.fn } });
    await pi.commands.get("plan")!.handler("", ctx);
    await expect(pi.emit("tool_call", sqlEvent("mcp__dbhub__execute_sql_app", "SELECT 1"), ctx)).resolves.toBeUndefined();
    await expect(
      pi.emit("tool_call", sqlEvent("execute_sql", "SELECT 1"), ctx),
    ).resolves.toBeUndefined();
    const denied = (await pi.emit(
      "tool_call",
      sqlEvent("mcp__dbhub__execute_sql_app", "UPDATE t SET a = 1", { parentToolCallId: "parent-4/0" }),
      ctx,
    )) as { block: boolean; reason: string; terminate: boolean };
    expect(denied).toMatchObject({ block: true, terminate: false });
    expect(denied.reason).toContain("Plan mode forbids non-readonly SQL");
    expect(denied.reason).toContain("/build");
    expect(dialog.calls()).toBe(0);
  });

  it("chill：只读放行，非只读仍需弹窗确认", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-sql-"));
    const pi = makeSqlPi(dir);
    const dialog = customDialog([["n"]]);
    const ctx = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, custom: dialog.fn } });
    await pi.commands.get("chill")!.handler("", ctx);
    await expect(pi.emit("tool_call", sqlEvent("mcp__dbhub__execute_sql_app", "SELECT 1"), ctx)).resolves.toBeUndefined();
    const denied = (await pi.emit("tool_call", sqlEvent("mcp__dbhub__execute_sql_app", "DROP TABLE t"), ctx)) as {
      block: boolean;
    };
    expect(denied.block).toBe(true);
    expect(dialog.calls()).toBe(1);
  });

  it("yolo：直接放行非只读 SQL，不分类不弹窗", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-sql-"));
    const pi = makeSqlPi(dir);
    const ctx = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, select: async () => "y: confirm yolo" } });
    await pi.commands.get("yolo")!.handler("", ctx);
    const ctxNoUi = makeCtx(dir);
    await expect(pi.emit("tool_call", sqlEvent("mcp__dbhub__execute_sql_app", "DROP TABLE t"), ctxNoUi)).resolves.toBeUndefined();
  });

  it("会话批准 key 收窄：仅同一模式+同一工具+SQL 原文完全一致才复用", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-sql-"));
    const pi = makeSqlPi(dir);
    const sql = "DELETE FROM users WHERE id = 1";
    const approveDialog = customDialog([["s"]]);
    let asks = 0;
    const denyCustom = customDialog([["n"]]);
    const ctx = makeCtx(dir, {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: never) => {
          asks++;
          return await approveDialog.fn(factory);
        },
      },
    });
    await expect(pi.emit("tool_call", sqlEvent("mcp__dbhub__execute_sql_app", sql), ctx)).resolves.toBeUndefined();

    // 原文完全一致：复用会话批准，不再弹窗
    const before = asks;
    await expect(pi.emit("tool_call", sqlEvent("mcp__dbhub__execute_sql_app", sql), ctx)).resolves.toBeUndefined();
    expect(asks).toBe(before);

    // 改空白（原文不同）：重新弹窗
    const changedCtx = { ...ctx, ui: { ...ctx.ui, custom: denyCustom.fn } };
    const whitespace = (await pi.emit(
      "tool_call",
      sqlEvent("mcp__dbhub__execute_sql_app", `${sql} `),
      changedCtx,
    )) as { block: boolean };
    expect(whitespace.block).toBe(true);

    // 换工具名（连接不同）：重新弹窗
    const otherTool = (await pi.emit(
      "tool_call",
      sqlEvent("execute_sql", sql),
      changedCtx,
    )) as { block: boolean };
    expect(otherTool.block).toBe(true);

    // 换模式（chill 批准不得免问 build 之外的隔离）：同一 SQL 在 chill 下重新弹窗
    await pi.commands.get("chill")!.handler("", ctx);
    const otherMode = (await pi.emit(
      "tool_call",
      sqlEvent("mcp__dbhub__execute_sql_app", sql),
      changedCtx,
    )) as { block: boolean };
    expect(otherMode.block).toBe(true);
    expect(asks).toBe(before);
  });

  it("未知方言/解析失败按 unknown 弹窗，plan 下直接 deny", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-permission-sql-"));
    const pi = makeSqlPi(dir);
    pi.getAllTools = () => [
      { name: "sqlite" },
      { name: "mcp__dbhub__execute_sql_unknown", description: "Execute SQL queries on the 'unknown' mongodb database" },
      { name: "mcp__dbhub__not_sql", description: "Execute SQL queries on the 'app' sqlite database" },
    ];
    const dialog = customDialog([["n"]]);
    const ctx = makeCtx(dir, { hasUI: true, ui: { notify: () => {}, custom: dialog.fn } });
    const denied = (await pi.emit(
      "tool_call",
      sqlEvent("mcp__dbhub__execute_sql_unknown", "SELECT 1"),
      ctx,
    )) as { block: boolean; reason: string };
    expect(denied.block).toBe(true);
    expect(denied.reason).toContain("unclassified SQL requires confirmation");
    // 工具名不匹配时，即使 description 含 DBHub 句式也不得拦截（不误杀）
    await expect(
      pi.emit("tool_call", sqlEvent("mcp__dbhub__not_sql", "DELETE FROM t"), ctx),
    ).resolves.toBeUndefined();
    expect(dialog.calls()).toBe(1);
    await pi.commands.get("plan")!.handler("", ctx);
    const planDenied = (await pi.emit(
      "tool_call",
      sqlEvent("mcp__dbhub__execute_sql_unknown", "SELECT 1"),
      ctx,
    )) as { block: boolean; reason: string };
    expect(planDenied.block).toBe(true);
    expect(planDenied.reason).toContain("Plan mode forbids non-readonly SQL");
    expect(dialog.calls()).toBe(1);
  });
});
