import { describe, expect, it } from "vitest";
import { createConfirmer, type ConfirmOptions } from "../src/ui.ts";

interface DialogComponent {
  handleInput(data: string): void;
  render(width: number): string[];
}

const fakeTheme = {
  fg: (color: string, text: string) => (color === "warning" ? `<W>${text}</W>` : text),
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};
const ESC = "\x1b";
const ENTER = "\r";
const PAGE_DOWN = "\x1b[6~";
const PAGE_UP = "\x1b[5~";
const DOWN = "\x1b[B";
const UP = "\x1b[A";

function makeUi(options: { rows?: number; input?: (title: string) => Promise<string | undefined>; failCustom?: boolean } = {}) {
  const rows = options.rows ?? 40;
  const notifications: string[] = [];
  const components: DialogComponent[] = [];
  const inputValues: (string | undefined)[] = [];
  let customCalls = 0;
  let pending: { resolve: (value: unknown) => void; component: DialogComponent } | undefined;

  const ctx = {
    hasUI: true,
    ui: {
      notify: (message: string) => notifications.push(message),
      input: async (title: string) => (options.input ? options.input(title) : inputValues.shift()),
      custom: async (
    factory: (
      tui: unknown,
      theme: unknown,
      keybindings: unknown,
      done: (value: unknown) => void,
    ) => DialogComponent,
    _opts?: unknown,
  ) => {
        customCalls++;
        if (options.failCustom) throw new Error("custom unavailable");
        return await new Promise((resolve) => {
          const component = factory(
            { terminal: { rows }, requestRender: () => {} },
            fakeTheme,
            {},
            (value: unknown) => {
              pending = undefined;
              resolve(value);
            },
          );
          components.push(component);
          pending = { resolve, component };
        });
      },
    },
  };

  const nextCustom = async (): Promise<DialogComponent> => {
    for (let i = 0; i < 20; i++) {
      if (pending) return pending.component;
      await Promise.resolve();
    }
    throw new Error("dialog did not open");
  };

  return {
    ctx,
    notifications,
    components,
    inputValues,
    nextCustom,
    calls: () => customCalls,
  };
}

async function press(ui: ReturnType<typeof makeUi>, keys: string[]): Promise<void> {
  const component = await ui.nextCustom();
  for (const key of keys) component.handleInput(key);
}

const baseOptions: ConfirmOptions = {
  title: "dangerous operation requires confirmation",
  details: ["command: git push"],
  dangerLevel: "danger",
};

describe("custom 确认弹窗交互契约", () => {
  it.each([
    ["y", "yes"],
    ["s", "session"],
    ["n", "no"],
    [ESC, "terminate"],
  ] as const)("%s 映射为 %s", async (key, expected) => {
    const ui = makeUi();
    const confirmer = createConfirmer();
    const promise = confirmer.confirm(ui.ctx as never, baseOptions);
    await press(ui, [key]);
    await expect(promise).resolves.toBe(expected);
  });

  it("默认焦点在 n（deny）：Enter 选中 deny，不会误放行", async () => {
    const ui = makeUi();
    const confirmer = createConfirmer();
    const promise = confirmer.confirm(ui.ctx as never, baseOptions);
    const component = await ui.nextCustom();
    expect(component.render(80).join("\n")).toContain("<W>n</W> deny");
    component.handleInput(ENTER);
    await expect(promise).resolves.toBe("no");
  });

  it.each([
    ["l", "<W>r</W> reason", { kind: "reason", customReason: "use placeholder" }],
    ["ll", "<W>Esc</W> stop", "terminate"],
    ["lll", "<W>y</W> allow", "yes"],
    ["llll", "<W>s</W> session", "session"],
    ["h", "<W>s</W> session", "session"],
    ["hh", "<W>y</W> allow", "yes"],
  ] as const)("h/l 移动焦点后 Enter 选中：%s → %s", async (keys, focusText, expected) => {
    const ui = makeUi();
    ui.inputValues.push("use placeholder");
    const confirmer = createConfirmer();
    const promise = confirmer.confirm(ui.ctx as never, baseOptions);
    const component = await ui.nextCustom();
    for (const k of keys) component.handleInput(k);
    expect(component.render(80).join("\n")).toContain(focusText);
    component.handleInput(ENTER);
    await expect(promise).resolves.toEqual(expected);
  });

  it("←/→ 同样移动焦点并循环", async () => {
    const ui = makeUi();
    const confirmer = createConfirmer();
    const promise = confirmer.confirm(ui.ctx as never, baseOptions);
    const component = await ui.nextCustom();
    component.handleInput("\x1b[C"); // right
    expect(component.render(80).join("\n")).toContain("<W>r</W> reason");
    component.handleInput("\x1b[D"); // left
    expect(component.render(80).join("\n")).toContain("<W>n</W> deny");
    component.handleInput("\x1b[D"); // left -> s
    expect(component.render(80).join("\n")).toContain("<W>s</W> session");
    component.handleInput(ENTER);
    await expect(promise).resolves.toBe("session");
  });

  it("r 进入输入框；空输入提示后重试", async () => {
    const ui = makeUi();
    ui.inputValues.push("", "use placeholder");
    const confirmer = createConfirmer();
    const promise = confirmer.confirm(ui.ctx as never, baseOptions);
    await press(ui, ["r"]);
    await expect(promise).resolves.toEqual({ kind: "reason", customReason: "use placeholder" });
    expect(ui.notifications.some((message) => message.includes("reason cannot be empty"))).toBe(true);
  });

  it("r 输入 Esc 后重新打开弹窗并可改用 Esc 终止", async () => {
    const ui = makeUi({ input: async () => undefined });
    const confirmer = createConfirmer();
    const promise = confirmer.confirm(ui.ctx as never, baseOptions);
    await press(ui, ["r"]);
    await press(ui, [ESC]);
    await expect(promise).resolves.toBe("terminate");
    expect(ui.calls()).toBe(2);
  });

  it("无 UI 环境默认拒绝且不弹窗", async () => {
    const confirmer = createConfirmer();
    const notifications: string[] = [];
    const ctx = {
      hasUI: false,
      ui: { notify: (message: string) => notifications.push(message) },
    };
    await expect(confirmer.confirm(ctx as never, baseOptions)).resolves.toBe("no");
    expect(notifications.some((message) => message.includes("no UI available"))).toBe(true);
  });

  it("确认 UI 异常时直接拒绝（fail closed）", async () => {
    const ui = makeUi({ failCustom: true });
    const confirmer = createConfirmer();
    await expect(confirmer.confirm(ui.ctx as never, baseOptions)).resolves.toBe("no");
  });

  it("并发确认串行排队，先后各自拿到结果", async () => {
    const ui = makeUi();
    const confirmer = createConfirmer();
    const first = confirmer.confirm(ui.ctx as never, baseOptions);
    const second = confirmer.confirm(ui.ctx as never, baseOptions);
    await press(ui, ["s"]);
    await expect(first).resolves.toBe("session");
    // 第二个弹窗在第一个完成前不得打开
    expect(ui.calls()).toBe(2);
    await press(ui, ["n"]);
    await expect(second).resolves.toBe("no");
  });
});

describe("SQL 长文本折叠/展开与滚动状态机", () => {
  const longSql = Array.from({ length: 24 }, (_, index) => `SELECT col_${index} FROM table_${index}`).join("\n");
  const sqlOptions: ConfirmOptions = {
    ...baseOptions,
    sql: { text: longSql, dialect: "postgres", sourceId: "app", statementClass: "ddl" },
  };

  it("短 SQL 完整展示，不出现折叠提示", async () => {
    const ui = makeUi({ rows: 40 });
    const confirmer = createConfirmer();
    const promise = confirmer.confirm(ui.ctx as never, {
      ...baseOptions,
      sql: { text: "SELECT 1", dialect: "sqlite", statementClass: "dml" },
    });
    const component = await ui.nextCustom();
    const output = component.render(80).join("\n");
    expect(output).toContain("SELECT 1");
    expect(output).not.toContain("press e to expand");
    component.handleInput("n");
    await promise;
  });

  it("长 SQL 默认折叠，e 展开后可看到完整 SQL，再按 e 收拢", async () => {
    const ui = makeUi({ rows: 60 });
    const confirmer = createConfirmer();
    const promise = confirmer.confirm(ui.ctx as never, sqlOptions);
    const component = await ui.nextCustom();
    const collapsed = component.render(80).join("\n");
    expect(collapsed).toContain("press e to expand");
    expect(collapsed).not.toContain("table_23");
    component.handleInput("e");
    const expanded = component.render(80).join("\n");
    expect(expanded).toContain("table_0");
    expect(expanded).toContain("table_23");
    expect(expanded).not.toContain("press e to expand");
    component.handleInput("e");
    const collapsedAgain = component.render(80).join("\n");
    expect(collapsedAgain).toContain("press e to expand");
    component.handleInput("n");
    await promise;
  });

  it("长 SQL 焦点环包含 e：聚焦 e 后 Enter 仅展开/收拢，不关闭弹窗", async () => {
    const ui = makeUi({ rows: 60 });
    const confirmer = createConfirmer();
    let settled = false;
    const promise = confirmer.confirm(ui.ctx as never, sqlOptions).then((value) => {
      settled = true;
      return value;
    });
    const component = await ui.nextCustom();
    component.handleInput("l"); // n -> r
    component.handleInput("l"); // r -> e
    expect(component.render(80).join("\n")).toContain("<W>e</W> expand");
    component.handleInput(ENTER);
    expect(component.render(80).join("\n")).toContain("<W>e</W> collapse");
    expect(settled).toBe(false);
    component.handleInput("l"); // e -> Esc
    expect(component.render(80).join("\n")).toContain("<W>Esc</W> stop");
    component.handleInput(ENTER);
    await expect(promise).resolves.toBe("terminate");
  });

  it("e 展开/收拢不会触发确认", async () => {
    const ui = makeUi({ rows: 60 });
    const confirmer = createConfirmer();
    let settled = false;
    const promise = confirmer.confirm(ui.ctx as never, sqlOptions).then((value) => {
      settled = true;
      return value;
    });
    const component = await ui.nextCustom();
    component.handleInput("e");
    component.handleInput("e");
    await Promise.resolve();
    expect(settled).toBe(false);
    component.handleInput(ESC);
    await expect(promise).resolves.toBe("terminate");
  });

  it("展开后 ↑/↓/PgUp/PgDn 在可滚动范围内移动", async () => {
    const ui = makeUi({ rows: 14 });
    const confirmer = createConfirmer();
    const promise = confirmer.confirm(ui.ctx as never, sqlOptions);
    const component = await ui.nextCustom();
    component.handleInput("e"); // expand
    const first = component.render(80).join("\n");
    expect(first).toMatch(/lines 1-\d+ of \d+/);
    component.handleInput(PAGE_DOWN);
    const second = component.render(80).join("\n");
    expect(second).not.toBe(first);
    expect(second).toMatch(/lines \d+-\d+ of \d+/);
    component.handleInput(PAGE_UP);
    expect(component.render(80).join("\n")).toBe(first);
    // 顶部继续上滚不越界
    component.handleInput(UP);
    component.handleInput(UP);
    expect(component.render(80).join("\n")).toBe(first);
    // 底部继续下滚不越界
    for (let i = 0; i < 20; i++) component.handleInput(PAGE_DOWN);
    const bottom = component.render(80).join("\n");
    expect(bottom).toMatch(/lines \d+-\d+ of \d+/);
    component.handleInput(PAGE_DOWN);
    expect(component.render(80).join("\n")).toBe(bottom);
    component.handleInput("n");
    await promise;
  });

  it("收拢状态忽略滚动键", async () => {
    const ui = makeUi({ rows: 60 });
    const confirmer = createConfirmer();
    const promise = confirmer.confirm(ui.ctx as never, sqlOptions);
    const component = await ui.nextCustom();
    const before = component.render(80).join("\n");
    component.handleInput(DOWN);
    component.handleInput(PAGE_DOWN);
    expect(component.render(80).join("\n")).toBe(before);
    component.handleInput("n");
    await promise;
  });
});
