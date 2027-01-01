# @inobit/pi-packages

**English** | [中文](./README.zh-CN.md)

A pnpm workspace monorepo of extensions for [Pi coding agent](https://pi.dev). Targets `@earendil-works/pi-coding-agent` 0.87.1+ (developed and tested against 1.12.0), loaded directly via jiti — no build step.

## Packages

| Package | Description |
| -- | --- |
| [`@inobit/pi-permission`](packages/pi-permission) | Lightweight permission control: sensitive file protection / project-boundary read-write separation / dangerous operation confirmation / plan-build read-only mode / relaxed `chill` mode / DBHub `execute_sql` read-only SQL guard |
| [`@inobit/pi-reader`](packages/pi-reader) | Reading mode: `alt+o` to toggle read-only, Vim-style paging (`ctrl-u/d/f/b` `gg/G` `j/k`), `?` help |
| [`@inobit/pi-todo`](packages/pi-todo) | Minimal-intrusion task list: `todo` tool + `/todos` command + persistent panel above the editor, state stored on the session branch and replayable |
| [`@inobit/pi-undo`](packages/pi-undo) | Undo last prompt: `/undo` + `alt+u`, single-per-turn, queue-aware, abort-then-undo |
| [`@inobit/pi-retry`](packages/pi-retry) | Manual transparent retry: `/retry` + `alt+r`, re-issues the last failed turn as-is with zero prompt injection |
| [`@inobit/pi-themes`](packages/pi-themes) | Curated themes: Rosé Pine, Tokyonight, Catppuccin and Solarized families with light & dark variants supporting `theme: "light/dark"` paired auto-switching |
| [`@inobit/pi-subagent-presets`](packages/pi-subagent-presets) | Batch-configure pi-subagents agent `model` + `thinking` per project, field-level merge of the global config, and export a reusable global profile template |
| [`@inobit/pi-nvim`](packages/pi-nvim) | Reuse your Neovim LSP setup inside Pi sessions: `nvim_lsp` (read-only diagnostics) and `nvim_format` (write-back formatting) over a per-session headless nvim daemon |
| [`@inobit/pi-instabox`](packages/pi-instabox) | Drive instabox sandboxes from Pi: `instabox_desktop_*` computer-use tools with per-call sandbox targeting (codemode-gated), plus a config-driven remote `chrome-devtools-mcp` server |

See each package's README (links above) for installation, configuration, and usage.

## Requirements

| Item | Version |
| -- | --- |
| Node.js | >=24 |
| pnpm | 11.22.0 (locked via `packageManager`) |
| Pi coding agent | 0.87.1+ (tested on 1.12.0) |

## Development

```bash
pnpm install                # install dependencies
pnpm check                  # type-check entire workspace (= pnpm -r run check)
pnpm test                   # run all tests (= pnpm -r run test)
pnpm --filter <pkg> test    # single package (e.g. --filter @inobit/pi-permission)
pnpm --filter <pkg> pack:check   # verify publish tarball
pi -ne -e ./packages/<pkg>   # local smoke (jiti direct load, --no-extensions excludes installed old version)
```

## License

MIT
