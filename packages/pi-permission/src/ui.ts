import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import type { DecisionSql } from "./decision.ts";

/** 用户确认结果。 */
export type ConfirmChoice =
  | "yes"
  | "session"
  | "no"
  | "terminate"
  | { kind: "reason"; customReason: string };

export interface ConfirmOptions {
  title: string;
  /** 风险等级：danger 用于 FR-4 危险操作（不可逆/高风险标注）。 */
  dangerLevel?: "info" | "warning" | "danger";
  details?: string[];
  /** SQL 调用附带的原始 SQL（弹窗中折叠显示、可展开滚动）。 */
  sql?: DecisionSql;
}

export interface Confirmer {
  confirm(ctx: ExtensionContext, options: ConfirmOptions): Promise<ConfirmChoice>;
}

type DialogResult = "yes" | "session" | "no" | "terminate" | "reason";
type FooterAction = DialogResult | "toggle" | "scroll";

interface FooterItem {
  id: FooterAction;
  key: string;
  label: string;
}

const BORDER_TL = "┌";
const BORDER_TR = "┐";
const BORDER_BL = "└";
const BORDER_BR = "┘";
const BORDER_H = "─";
const BORDER_V = "│";
/** 折叠状态下最多展示的 SQL 行数（按折行后计）。 */
const COLLAPSED_SQL_LINES = 8;
const MAX_CONTENT_WIDTH = 96;

function createConfirmDialog(
  options: ConfirmOptions,
  theme: Theme,
  tui: TUI,
  done: (result: DialogResult) => void,
): Component {
  const sql = options.sql;
  const rawSql = sql?.text ?? "";
  const sqlRawLines = rawSql === "" ? 0 : rawSql.split(/\r\n|\r|\n/).length;
  let expanded = false;
  let scroll = 0;
  let lastMaxScroll = 0;
  let lastPage = 1;
  let lastContentWidth = 80;
  // 默认焦点落在 deny：Enter 选中焦点项，但不会一按回车就放行。
  let focusId: FooterAction = "no";
  let wrappedCache: { width: number; lines: string[] } | undefined;

  const sqlWrapped = (width: number): string[] => {
    if (wrappedCache?.width === width) return wrappedCache.lines;
    const lines: string[] = [];
    for (const rawLine of rawSql.split(/\r\n|\r|\n/)) {
      lines.push(...wrapTextWithAnsi(rawLine.replace(/\t/g, "    "), width));
    }
    wrappedCache = { width, lines };
    return lines;
  };

  const footerItems = (): FooterItem[] => {
    const items: FooterItem[] = [
      { id: "yes", key: "y", label: "allow" },
      { id: "session", key: "s", label: "session" },
      { id: "no", key: "n", label: "deny" },
      { id: "reason", key: "r", label: "reason" },
    ];
    const collapsible = sql !== undefined && sqlWrapped(lastContentWidth).length > COLLAPSED_SQL_LINES;
    if (sql && collapsible) items.push({ id: "toggle", key: "e", label: expanded ? "collapse" : "expand" });
    if (sql && expanded) items.push({ id: "scroll", key: "↑↓ PgUp/PgDn", label: "scroll" });
    items.push({ id: "terminate", key: "Esc", label: "stop" });
    return items;
  };

  const focusable = (): FooterItem[] => footerItems().filter((item) => item.id !== "scroll");

  const activateFocus = () => {
    switch (focusId) {
      case "yes":
        done("yes");
        return;
      case "session":
        done("session");
        return;
      case "no":
        done("no");
        return;
      case "reason":
        done("reason");
        return;
      case "toggle":
        expanded = !expanded;
        scroll = 0;
        tui.requestRender();
        return;
      case "terminate":
        done("terminate");
        return;
      default:
        return;
    }
  };

  const moveFocus = (delta: number) => {
    const items = focusable();
    let index = items.findIndex((item) => item.id === focusId);
    if (index === -1) {
      focusId = "no";
      index = items.findIndex((item) => item.id === focusId);
    }
    focusId = items[(index + delta + items.length) % items.length]!.id;
    tui.requestRender();
  };

  const renderFooter = (items: FooterItem[]): string =>
    items
      .map((item) => {
        const color = item.id === focusId ? "warning" : "accent";
        return `${theme.bold(theme.fg(color, item.key))} ${theme.fg("dim", item.label)}`;
      })
      .join(theme.fg("dim", " · "));

  const scrollBy = (delta: number) => {
    const next = Math.min(lastMaxScroll, Math.max(0, scroll + delta));
    if (next === scroll) return;
    scroll = next;
    tui.requestRender();
  };

  return {
    invalidate() {
      wrappedCache = undefined;
    },
    handleInput(data: string) {
      // h/l（或 ←/→）在 y/s/n/r/e/Esc 上循环移动焦点，Enter 选中聚焦项；直接快捷键仍立即生效。
      if (matchesKey(data, "enter") || matchesKey(data, "return")) {
        activateFocus();
        return;
      }
      if (matchesKey(data, "h") || matchesKey(data, "left")) {
        moveFocus(-1);
        return;
      }
      if (matchesKey(data, "l") || matchesKey(data, "right")) {
        moveFocus(1);
        return;
      }
      if (matchesKey(data, "y")) {
        done("yes");
        return;
      }
      if (matchesKey(data, "s")) {
        done("session");
        return;
      }
      if (matchesKey(data, "n")) {
        done("no");
        return;
      }
      if (matchesKey(data, "r")) {
        done("reason");
        return;
      }
      if (matchesKey(data, "escape")) {
        done("terminate");
        return;
      }
      if (!sql) return;
      if (matchesKey(data, "e")) {
        expanded = !expanded;
        scroll = 0;
        tui.requestRender();
        return;
      }
      if (!expanded) return;
      if (matchesKey(data, "up")) scrollBy(-1);
      else if (matchesKey(data, "down")) scrollBy(1);
      else if (matchesKey(data, "pageUp")) scrollBy(-lastPage);
      else if (matchesKey(data, "pageDown")) scrollBy(lastPage);
    },
    render(width: number): string[] {
      const contentW = Math.max(20, Math.min(width - 8, MAX_CONTENT_WIDTH));
      lastContentWidth = contentW;
      const frameW = contentW + 4;
      const rows = tui.terminal?.rows ?? 24;
      const panel = (text: string) => theme.bg("toolPendingBg", text);
      const border = (text: string) => panel(theme.fg("border", text));
      const divider = (text: string) => panel(theme.fg("borderMuted", text));
      const card = (line: string) =>
        panel(
          `${theme.fg("border", BORDER_V)} ${truncateToWidth(line, contentW, "", true)} ${theme.fg("border", BORDER_V)}`,
        );

      const titlePrefix = options.dangerLevel === "danger" ? "⚠ " : "";
      const titleColor =
        options.dangerLevel === "danger" ? "error" : options.dangerLevel === "warning" ? "warning" : "accent";
      const titleLines = wrapTextWithAnsi(`${titlePrefix}${options.title}`, contentW).map((line) =>
        theme.bold(theme.fg(titleColor, line)),
      );

      const detailLines: string[] = [];
      for (const detail of options.details ?? []) {
        detailLines.push(...wrapTextWithAnsi(`• ${detail}`, contentW).map((line) => theme.fg("muted", line)));
      }

      const allSqlLines = sql ? sqlWrapped(contentW) : [];
      const collapsible = sql !== undefined && allSqlLines.length > COLLAPSED_SQL_LINES;

      const footerLines = wrapTextWithAnsi(renderFooter(footerItems()), contentW);

      const separatorCount = sql ? 2 : 0;
      const collapsedStatusCount = sql && collapsible && !expanded ? 1 : 0;
      const fixedCount =
        1 + titleLines.length + detailLines.length + separatorCount + footerLines.length + 1 + collapsedStatusCount;
      const sqlViewport = sql ? Math.max(1, rows - fixedCount - 1) : 0;

      const lines: string[] = [];
      lines.push(border(`${BORDER_TL}${BORDER_H.repeat(frameW - 2)}${BORDER_TR}`));
      for (const line of titleLines) lines.push(card(line));
      for (const line of detailLines) lines.push(card(line));

      if (sql) {
        lines.push(card(divider(BORDER_H.repeat(contentW))));
        let shown: string[];
        let headerSuffix = "";
        let collapsedStatus: string | undefined;
        if (expanded || !collapsible) {
          const page = Math.max(1, sqlViewport - 1);
          lastPage = page;
          lastMaxScroll = Math.max(0, allSqlLines.length - sqlViewport);
          if (scroll > lastMaxScroll) scroll = lastMaxScroll;
          const end = Math.min(allSqlLines.length, scroll + sqlViewport);
          shown = allSqlLines.slice(scroll, end);
          if (lastMaxScroll > 0) headerSuffix = ` · lines ${scroll + 1}-${end} of ${allSqlLines.length}`;
        } else {
          lastMaxScroll = 0;
          lastPage = 1;
          scroll = 0;
          const headCount = Math.max(1, Math.min(COLLAPSED_SQL_LINES, sqlViewport));
          shown = allSqlLines.slice(0, headCount);
          collapsedStatus =
            `… ${allSqlLines.length - headCount} more lines — press ` +
            theme.bold(theme.fg("accent", "e")) +
            " to expand";
        }
        const sqlHeader =
          theme.bold(theme.fg("accent", "SQL")) +
          theme.fg("dim",
            ` · ${sql.dialect ?? "unknown dialect"}` +
            (sql.sourceId ? ` · ${sql.sourceId}` : "") +
            ` · ${rawSql.length} chars / ${sqlRawLines} lines` +
            headerSuffix,
          );
        lines.push(card(truncateToWidth(sqlHeader, contentW, "…")));
        if (collapsedStatus) lines.push(card(theme.fg("dim", collapsedStatus)));
        for (const line of shown) lines.push(card(line));
        lines.push(card(divider(BORDER_H.repeat(contentW))));
      }

      for (const line of footerLines) lines.push(card(line));
      lines.push(border(`${BORDER_BL}${BORDER_H.repeat(frameW - 2)}${BORDER_BR}`));
      return lines;
    },
  };
}

/**
 * ask 决策的用户交互封装。
 *
 * 交互约定：`y` 允许本次 / `s` 允许本会话 / `n` 拒绝 / `r` 拒绝并填写理由 / `Esc` 硬终止；
 * Enter 不绑定确认（无默认选中项）；SQL 弹窗支持 `e` 展开/收拢与 ↑/↓/PgUp/PgDn 滚动。
 * 无 UI 环境（rpc/json/print）降级为拒绝；确认 UI 失败同样拒绝。
 */
export function createConfirmer(): Confirmer {
  let queue: Promise<unknown> = Promise.resolve();

  const confirmNow = async (ctx: ExtensionContext, options: ConfirmOptions): Promise<ConfirmChoice> => {
    if (!ctx.hasUI) {
      ctx.ui.notify(`[pi-permission] ${options.title} (no UI available, defaulting to deny)`, "error");
      return "no";
    }
    // 顶层弹窗循环：r 进入 input，input Esc 回到弹窗
    while (true) {
      let result: DialogResult;
      try {
        result = await ctx.ui.custom<DialogResult>(
          (tui, theme, _keybindings, done) => createConfirmDialog(options, theme, tui, done),
          {
            overlay: true,
            blocked: { kind: "permission", message: options.title },
          },
        );
      } catch {
        return "no";
      }
      if (result === "yes" || result === "session" || result === "no" || result === "terminate") return result;
      if (result === "reason") {
        while (true) {
          const input = await ctx.ui.input(
            "Deny reason — emacs keys, Enter submit, Esc to go back",
            "e.g. use .env.example instead",
          );
          if (input === undefined) break;
          const trimmed = input.trim();
          if (trimmed === "") {
            ctx.ui.notify("[pi-permission] reason cannot be empty", "warning");
            continue;
          }
          return { kind: "reason", customReason: trimmed };
        }
        continue;
      }
      return "no";
    }
  };

  return {
    confirm(ctx, options) {
      const run = () => confirmNow(ctx, options);
      const result = queue.then(run, run);
      queue = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
