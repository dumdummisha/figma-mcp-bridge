# misha-figma

An MCP server that lets AI agents read and edit Figma files. It reads the supported design files your Figma account can open through Figma's REST API, and edits files open in the Figma desktop app through a development plugin and the Plugin API, the same API Figma's own `use_figma` tool runs scripts against, with no MCP call quota. It works in Claude Code, OpenCode, Codex, Antigravity CLI and any other MCP client that speaks protocol revision 2026-07-28. The repository is `figma-mcp-bridge`; the server and package are `misha-figma`.

- **Installing it for your agent?** Follow [Setup](#setup).
- **Wondering how agents use the tools?** Read the usage guides, [`skills/workflow-figma/SKILL.md`](skills/workflow-figma/SKILL.md) for reading and [`skills/figma-bridge/SKILL.md`](skills/figma-bridge/SKILL.md) for editing, which the server serves to agents itself.
- **Changing the server?** See [Development](#development).

## How it works

```
agent ──stdio──> misha-figma ──HTTPS──> api.figma.com                                           (reading tools)
                             ──ws://localhost:38547──> plugin UI ──postMessage──> Plugin API    (plugin tools)
```

The reading tools call Figma's REST API with a personal access token and need no app running. The plugin tools need the desktop app: every agent session starts its own server process, the first one binds the port and becomes the hub that plugins connect to, the others connect to it, and one takes over when it exits. Each Figma file you want edited runs its own copy of the plugin.

## Tools

| Tool               | What it does                                                                                                         | Needs                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `figma_outline`    | Outlines a file, page or section from a pasted URL, or finds a screen by name or copy.                               | Personal access token       |
| `figma_inspect`    | Returns the exact spec of one screen or element: copy, colors, type styles, fonts, layout and components.            | Personal access token       |
| `figma_render`     | Renders nodes to image files, and can attach them or have a vision model describe them.                              | Personal access token       |
| `figma_status`     | Lists the connected files with the session to pass to the other tools, or says why none is connected and what to do. | Reports both                |
| `figma_run_script` | Runs Plugin API JavaScript in a connected file and returns its value as JSON, with its `console.log` lines.          | Desktop app with the plugin |
| `figma_export_png` | Renders a node of a connected file to PNG and returns the image.                                                     | Desktop app with the plugin |

A reading tool that has no token says so and gives the `login` command; a plugin tool with no connected file says to run the plugin in the desktop app. `figma_status` reports the bridge's state and whether a personal access token is stored. Each plugin window runs one command at a time, so a second command for the same file fails as busy until the first finishes.

The usage guides cover the rest: the call order and recipes for reading, how scripts run and what they return, undo, what each failure means, and recovery. The server serves them through the MCP Skills extension and as the resources `skill://workflow-figma/SKILL.md` and `skill://figma-bridge/SKILL.md`, which its instructions name. Claude Code reads them with its MCP resource tools; OpenCode 2.4.5 also loads them as skills when `"experimental": { "mcp_skills": true }` is set.

## Setup

Requirements: macOS or Linux (the token files rely on POSIX permissions), Node 24 or later (`engines.node` in `package.json`, the floor of the mcp-kit library it is built on) and pnpm. The reading tools need a Figma account that can open the files. The plugin tools need the Figma desktop app (development plugins cannot be imported in the browser). Vision descriptions from `figma_render` run `claude` or `opencode`, signed in, from the `PATH` your MCP client starts the server with, and `ffmpeg` from that `PATH` too when a rendered image is larger than 1080 pixels on its longest edge, since it is scaled down first. Saving or attaching renders needs none of them.

The server speaks only MCP protocol revision 2026-07-28 and refuses clients that offer only the 2025 `initialize` handshake. Claude Code 2.1.274 and later and OpenCode 2.4.0 and later negotiate 2026-07-28 by default; Codex CLI 0.174.0 and Antigravity CLI 1.5.25 negotiated it in testing.

1. Build the server:

   ```sh
   pnpm install
   pnpm build
   ```

2. Add it to your agent:

   ```sh
   # Claude Code
   claude mcp add --scope user misha-figma -- node /absolute/path/to/figma-mcp-bridge/dist/cli.js
   # Codex
   codex mcp add misha-figma -- node /absolute/path/to/figma-mcp-bridge/dist/cli.js
   # Antigravity CLI
   agy mcp add misha-figma node /absolute/path/to/figma-mcp-bridge/dist/cli.js
   ```

   In OpenCode, add it under `mcp.servers` in `opencode.json`:

   ```json
   {
     "mcp": {
       "servers": {
         "misha-figma": {
           "type": "local",
           "command": ["node", "/absolute/path/to/figma-mcp-bridge/dist/cli.js"]
         }
       }
     }
   }
   ```

   A client that has this server registered under another name, such as `figma-bridge`, removes that entry and adds `misha-figma` instead.

3. For the reading tools, create a personal access token in Figma (**Settings › Security › Personal access tokens**) with the `file_content:read` and `file_metadata:read` scopes, then store it from a terminal:

   ```sh
   node /absolute/path/to/figma-mcp-bridge/dist/cli.js login
   ```

   It asks for the token without showing it (or reads it from a pipe, such as `pbpaste | node .../dist/cli.js login`), checks it with Figma and stores it in `~/.misha-figma/personal-access-token`. The tools read it on every call, so no restart is needed.

4. For the plugin tools, in the Figma desktop app, choose **Plugins › Development › Import plugin from manifest…** and pick `plugin/manifest.json`.
5. Open the file to edit and run **Plugins › Development › Figma MCP Bridge**. Paste the bridge token from `~/.figma-mcp-bridge/token` once (on macOS, `pbcopy < ~/.figma-mcp-bridge/token` copies it); the plugin keeps it. The server creates that token on its first start. Leave the plugin window open (you can collapse it) while agents work in the file.

The two tokens are separate: the personal access token lets the reading tools call Figma's API, and the bridge token lets the plugin and the server prove themselves to each other. Neither replaces the other.

After updating the server, restart every agent session that runs it at the same time: sessions share one hub, and a hub from an older version can drop requests from a newer session.

### Environment and files

| Name                                   | What it is                                                                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `FIGMA_CACHE_DIR`                      | Optional environment variable: an absolute folder for the reading tools' cache instead of `~/.misha-figma/cache`. Set it in the client's entry. |
| `~/.misha-figma/personal-access-token` | The personal access token, written by `login`.                                                                                                  |
| `~/.misha-figma/cache`                 | Figma's API responses and rendered images.                                                                                                      |
| `~/.figma-mcp-bridge/token`            | The bridge token the plugin asks for, created at the first start.                                                                               |
| `.opencode/config/figma.json`          | Optional file aliases (`{ "files": { "main": "<Figma URL>" } }`), read from the folder the MCP client starts the server in.                     |

### Approvals

`figma_status`, `figma_export_png`, `figma_outline` and `figma_inspect` are marked read-only, `figma_render` writes image files, and `figma_run_script` is marked destructive. Your client and its permission rules decide whether it asks before running a tool:

- **Codex** runs the read-only tools without asking and asks before the others in an interactive session. Headless `codex exec` cannot ask, so it cancels those calls before they reach the server. For trusted headless runs, set `approval_mode = "approve"` under `[mcp_servers.misha-figma.tools.figma_run_script]` in `~/.codex/config.toml`, or `default_tools_approval_mode = "approve"` under `[mcp_servers.misha-figma]` for every tool of the server.
- **OpenCode** turns on Code Mode for each server by default: the model reaches the tools through code execution, and per-tool permission rules (such as one for `misha-figma_figma_run_script`) do not apply to them. Add `"codemode": false` to the server's entry when you rely on those rules.
- **Antigravity CLI** permission rules name a tool as `mcp(misha-figma/figma_run_script)`, or every tool of the server as `mcp(misha-figma/*)`.

## Security

- The server listens on the loopback addresses only, and refuses connections from web page origins before the handshake.
- Both ends of every plugin connection prove they know the bridge token with an HMAC challenge-response; the token itself never crosses the socket.
- The plugin and other sessions relay nothing, and the plugin does not even name its file, until the server on the port has proved itself. A different program that takes the port first learns nothing and cannot send the plugin commands.
- The hub holds the port on both loopback addresses `localhost` resolves to (127.0.0.1 and ::1), and no session becomes the hub while another program holds either, so nothing can sit on the second address between the plugin and the server.
- Both token files and their folders must belong to you and be private (modes 0600 and 0700, with no access control list granting other accounts access). Otherwise the tools that need that token refuse to use it and say why, because a token other accounts could read may already be exposed.
- To get a new bridge token, stop every agent session that runs misha-figma (each keeps the token it read), delete `~/.figma-mcp-bridge`, start a session to create a new token, and paste it into the plugin. To replace the personal access token, revoke it in Figma and run `login` again.
- `figma_run_script` runs arbitrary code with full access to the open file and to the plugin's own storage, which holds the bridge token. Anything that can talk to your agent can change or delete the file's content, and choosing a session selects a file but does not limit what a script can do. Figma's version history is the undo of last resort.
- Layer names, text and designer notes in a file are input to your agent, whichever tool returns them. Treat files from others as untrusted.

The server assumes one person uses the computer. Any program under your own account can read the token files. On a computer shared by several user accounts, a program under another account that takes the port before an agent session starts could relay the plugin's connection and read or alter what passes through it. Messages after the handshake are not signed or encrypted.

## Limits

From Figma:

- The plugin must be running in each file, in the desktop app.
- A long synchronous script blocks the Figma editor until it finishes, and Figma cannot interrupt a running script.
- Plan limits still apply through the Plugin API, for example the Starter plan's 3 pages per file and single variable mode per collection.
- The REST API rate-limits file, node and image reads by plan and seat. The reading tools wait out a short `Retry-After` once and otherwise report the limit; cached responses stay usable.
- The REST API serves design files only, so the reading tools cannot open a Figma Slides deck, and no REST endpoint writes file content.

From the server:

- A WebSocket message, a command or its result, is capped at 100 MiB (the `ws` library's default, `MAX_MESSAGE_BYTES` in `src/protocol.ts`). The plugin refuses to send a larger result and says whether the command finished.
- Each MCP response must fit in one stdio line of the MCP SDK client (its 10 MiB read buffer less a 64 KiB reserve, `MAX_LINE_BYTES` from [mcp-kit](https://github.com/dumdummisha/mcp-kit)). A larger one comes back as an error that says what to do instead, such as exporting at a smaller scale or returning less.
- The reading tools bound what one call fetches, renders and returns (`src/rest/config.ts` holds each bound with its reason); the workflow guide lists them for agents.

From the caller and the MCP client:

- `timeoutSeconds`, required on every script and export, sets how long the bridge waits for Figma. Your MCP client may stop waiting sooner (Antigravity CLI 1.5.25 after 180 s and Codex CLI 0.174.0 after 300 s, as measured). Either way a script that is still running keeps running in the file.
- Your MCP client may also save a long result to a file and give the model only its path. The bridge guide lists each client's wait and result-size limits.

## Development

```sh
pnpm typecheck
pnpm test
pnpm test:smoke
pnpm format:check
pnpm build
```

The tests run on the Node versions Vitest 5 supports (`^22.12.0 || ^24.0.0 || >=26.0.0`), which leaves out Node 25 of the runtime range. CI (`.github/workflows/ci.yml`) runs them on Node 24. Serving and shutdown, the command line and `login`, the result size limit, the guides' serving, the private-file checks, the vision reader and the test helpers come from [mcp-kit](https://github.com/dumdummisha/mcp-kit), pinned by commit in `package.json`; its own tests cover them, the access control list check on macOS included. `pnpm build` runs the kit's `mcp-kit-build`, which bundles `dist/cli.js`, then bundles the plugin with esbuild. The reading tools' tests run against a local stand-in for Figma's REST API and fake `claude` and `opencode` programs, so they call neither Figma nor a model. `pnpm test:smoke` builds `dist/cli.js` and drives a staged copy of what `files` in `package.json` lists (`dist/`, `skills/` and the plugin's three files) over stdio with the MCP SDK client (`test/cli.test.ts`), checking that the staged plugin's manifest finds its files; it needs port 38547 free, skips on a desktop where an agent session holds it, and always runs on CI.

Keep these in step:

- The port 38547 appears in `src/protocol.ts`, `plugin/manifest.json` and `plugin/ui.html`; the message cap (`src/protocol.ts`) and the handshake deadline (`src/bridge.ts`) are repeated in `plugin/ui.html`. A test checks they agree.
- The plugin sandbox has no crypto API, so `plugin/src/hmac.ts` implements HMAC-SHA256, and a test checks it against `node:crypto`.
- The tests check that the server serves both guides in `skills/` as they are on disk; update them with any change to the tools' behaviour or limits.

## License

MIT
