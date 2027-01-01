# @inobit/pi-packages

[English](./README.md) | **中文**

Pi coding agent 扩展包的 monorepo（pnpm workspace）。面向 `@earendil-works/pi-coding-agent` 0.87.1+（开发与测试基线为 1.12.0），扩展经 jiti 直载、无需编译。

## 包列表

| 包 | 说明 |
| -- | ---- |
| [`@inobit/pi-permission`](packages/pi-permission) | 轻量权限控制扩展：敏感文件保护 / 项目边界读写区分 / 敏感操作确认 / plan-build 只读模式 / chill 放松档 / DBHub `execute_sql` 只读 SQL 拦截 |
| [`@inobit/pi-reader`](packages/pi-reader) | 阅读模式扩展：`alt+o` 切换只读、 Vim 风格翻页（`ctrl-u/d/f/b` `gg/G` `j/k`）、`?` 帮助 |
| [`@inobit/pi-todo`](packages/pi-todo) | 最小侵入任务清单扩展：`todo` 工具 + `/todos` 命令 + 编辑器上方常驻面板，状态存会话分支可重放 |
| [`@inobit/pi-undo`](packages/pi-undo) | 撤销扩展：`/undo` + `alt+u`，单次/轮、队列感知、原子 abort 再撤 |
| [`@inobit/pi-themes`](packages/pi-themes) | 精选主题包：Rosé Pine / TokyoNight / Catppuccin / Solarized 四族亮暗主题，支持 `theme: "亮/暗"` 配对自动切换 |
| [`@inobit/pi-subagent-presets`](packages/pi-subagent-presets) | 按项目批量配置 pi-subagents 各 agent 的 model 与 thinking，字段级合并全局配置，并导出可复用的全局 profile 模板 |
| [`@inobit/pi-instabox`](packages/pi-instabox) | 驱动 instabox 沙箱：`instabox_desktop_*` 桌面工具（按调用指定 `box`，需 codemode 激活）+ 按配置注册的远端 `chrome-devtools-mcp` |

各包安装、配置、使用详见其 README（上表链接）。

## 环境要求

| 项 | 版本 |
| -- | ---- |
| Node.js | >=24 |
| pnpm | 11.22.0（`packageManager` 锁定） |
| Pi coding agent | 0.87.1+（测试基线 1.12.0） |

## 开发

```bash
pnpm install                # 安装依赖
pnpm check                  # 全仓类型检查（= pnpm -r run check）
pnpm test                   # 全仓测试（= pnpm -r run test）
pnpm --filter <pkg> test    # 单包测试（如 --filter @inobit/pi-permission）
pnpm --filter <pkg> pack:check   # 检查发布 tarball
pi -ne -e ./packages/<pkg>   # 本地冒烟（jiti 直载，--no-extensions 屏蔽已安装旧版）
```

## License

MIT
