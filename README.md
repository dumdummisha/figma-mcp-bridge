# Figma MCP Bridge

An MCP server that lets AI agents edit files open in the Figma desktop app through the Figma Plugin API, the same API Figma's own `use_figma` tool runs scripts against. A development plugin in each file talks to the server over a localhost WebSocket, so there is no MCP call quota; the [limits](#limits) that remain are listed below. It works in Claude Code, OpenCode, Codex, Antigravity CLI and any other MCP client that speaks protocol revision 2026-07-28.

- **Installing it for your agent?** Follow [Setup](#setup).
- **Wondering how agents use the tools?** Read the usage guide, [`skills/figma-bridge/SKILL.md`](skills/figma-bridge/SKILL.md), which the server serves to agents itself.
- **Changing the bridge?** See [Development](#development).

## How it works

```
agent ──stdio──> figma-mcp-bridge ──ws://localhost:38547──> plugin UI ──postMessage──> plugin sandbox (Plugin API)
```

Every agent session starts its own server process. The first one binds the port and becomes the hub that plugins connect to; the others connect to it, and one takes over when it exits. Each Figma file you want edited runs its own copy of the plugin.

## Tools

| Tool               | What it does                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `figma_status`     | Lists the connected files with the session to pass to the other tools, or says why none is connected and what to do. |
| `figma_run_script` | Runs Plugin API JavaScript in a connected file and returns its value as JSON, with its `console.log` lines.          |
| `figma_export_png` | Renders a node to PNG and returns the image.                                                                         |

Each plugin window runs one command at a time, so a second command for the same file fails as busy until the first finishes.

The usage guide covers the rest: how scripts run and what they return, undo, what each failure means, and recovery. The server serves it through the MCP Skills extension and as the resource `skill://figma-bridge/SKILL.md`, which its instructions name. Claude Code reads it with its MCP resource tools; OpenCode 2.4.5 also loads it as the skill `figma-bridge:figma-bridge` when `"experimental": { "mcp_skills": true }` is set.

## Setup

Requirements: macOS or Linux (the token file relies on POSIX permissions), Node 20 or later (`engines.node` in `package.json`, matching the MCP SDK), pnpm, and the Figma desktop app (development plugins cannot be imported in the browser).

The server speaks only MCP protocol revision 2026-07-28 and refuses clients that offer only the 2025 `initialize` handshake. Claude Code 2.1.274 and later and OpenCode 2.4.0 and later negotiate 2026-07-28 by default; Codex CLI 0.174.0 and Antigravity CLI 1.5.25 negotiated it in testing.

1. Build the server:

   ```sh
   pnpm install
   pnpm build
   ```

2. Add it to your agent:

   ```sh
   # Claude Code
   claude mcp add --scope user figma-bridge -- node /absolute/path/to/figma-mcp-bridge/dist/cli.js
   # Codex
   codex mcp add figma-bridge -- node /absolute/path/to/figma-mcp-bridge/dist/cli.js
   # Antigravity CLI
   agy mcp add figma-bridge node /absolute/path/to/figma-mcp-bridge/dist/cli.js
   ```

   In OpenCode, add it under `mcp.servers` in `opencode.json`:

   ```json
   {
     "mcp": {
       "servers": {
         "figma-bridge": {
           "type": "local",
           "command": ["node", "/absolute/path/to/figma-mcp-bridge/dist/cli.js"]
         }
       }
     }
   }
   ```

   The server needs no environment variables. Its first start creates the token file `~/.figma-mcp-bridge/token` (mode 0600).

3. In the Figma desktop app, choose **Plugins › Development › Import plugin from manifest…** and pick `plugin/manifest.json`.
4. Open the file to edit and run **Plugins › Development › Figma MCP Bridge**. Paste the token from `~/.figma-mcp-bridge/token` once (on macOS, `pbcopy < ~/.figma-mcp-bridge/token` copies it); the plugin keeps it. Leave the plugin window open (you can collapse it) while agents work in the file.

After updating the bridge, restart every agent session that runs it at the same time: sessions share one hub, and a hub from an older version can drop requests from a newer session.

### Approvals

`figma_status` and `figma_export_png` are marked read-only and `figma_run_script` destructive. Your client and its permission rules decide whether it asks before running a tool:

- **Codex** runs the read-only tools without asking and asks before `figma_run_script` in an interactive session. Headless `codex exec` cannot ask, so it cancels that call before it reaches the server. For trusted headless runs, set `approval_mode = "approve"` under `[mcp_servers.figma-bridge.tools.figma_run_script]` in `~/.codex/config.toml`, or `default_tools_approval_mode = "approve"` under `[mcp_servers.figma-bridge]` for every tool of the server.
- **OpenCode** turns on Code Mode for each server by default: the model reaches the tools through code execution, and per-tool permission rules (such as one for `figma-bridge_figma_run_script`) do not apply to them. Add `"codemode": false` to the server's entry when you rely on those rules.
- **Antigravity CLI** permission rules name a tool as `mcp(figma-bridge/figma_run_script)`, or every tool of the server as `mcp(figma-bridge/*)`.

## Security

- The server listens on the loopback addresses only, and refuses connections from web page origins before the handshake.
- Both ends of every connection prove they know the token with an HMAC challenge-response; the token itself never crosses the socket.
- The plugin and other sessions relay nothing, and the plugin does not even name its file, until the server on the port has proved itself. A different program that takes the port first learns nothing and cannot send the plugin commands.
- The hub holds the port on both loopback addresses `localhost` resolves to (127.0.0.1 and ::1), and no session becomes the hub while another program holds either, so nothing can sit on the second address between the plugin and the server.
- The token file and its folder must belong to you and be private (modes 0600 and 0700, with no access control list granting other accounts access). Otherwise the bridge does not listen and every tool reports why, because a token other accounts could read may already be exposed.
- To get a new token, stop every agent session that runs the bridge (each keeps the token it read), delete `~/.figma-mcp-bridge`, start a session to create a new token, and paste it into the plugin.
- `figma_run_script` runs arbitrary code with full access to the open file and to the plugin's own storage, which holds the token. Anything that can talk to your agent can change or delete the file's content, and choosing a session selects a file but does not limit what a script can do. Figma's version history is the undo of last resort.
- Layer names and text in a file are input to your agent. Treat files from others as untrusted.

The bridge assumes one person uses the computer. Any program under your own account can read the token file. On a computer shared by several user accounts, a program under another account that takes the port before an agent session starts could relay the plugin's connection and read or alter what passes through it. Messages after the handshake are not signed or encrypted.

## Limits

From Figma:

- The plugin must be running in each file, in the desktop app.
- A long synchronous script blocks the Figma editor until it finishes, and Figma cannot interrupt a running script.
- Plan limits still apply through the Plugin API, for example the Starter plan's 3 pages per file and single variable mode per collection.

From the bridge:

- A WebSocket message, a command or its result, is capped at 100 MiB (the `ws` library's default, `MAX_MESSAGE_BYTES` in `src/protocol.ts`). The plugin refuses to send a larger result and says whether the command finished.
- Each MCP response must fit in one stdio line of the MCP SDK client (its 10 MiB read buffer less a 64 KiB reserve, `MAX_LINE_BYTES` from [mcp-kit](https://github.com/dumdummisha/mcp-kit)). A larger one comes back as an error that says what to do instead, such as exporting at a smaller scale or returning less.

From the caller and the MCP client:

- `timeoutSeconds`, required on every script and export, sets how long the bridge waits for Figma. Your MCP client may stop waiting sooner (Antigravity CLI 1.5.25 after 180 s and Codex CLI 0.174.0 after 300 s, as measured). Either way a script that is still running keeps running in the file.
- Your MCP client may also save a long result to a file and give the model only its path. The usage guide lists each client's wait and result-size limits.

## Development

```sh
pnpm typecheck
pnpm test
pnpm test:smoke
pnpm format:check
pnpm build
```

The tests run on the Node versions Vitest 5 supports (`^22.12.0 || ^24.0.0 || >=26.0.0`), which is narrower than the runtime requirement. CI (`.github/workflows/ci.yml`) runs them on Node 24. Serving and shutdown, the result size limit, the guide's serving, the token file's private-file checks and the test helpers come from [mcp-kit](https://github.com/dumdummisha/mcp-kit), pinned by commit in `package.json`; its own tests cover them, the access control list check on macOS included. `pnpm build` runs the kit's `mcp-kit-build`, which bundles `dist/cli.js`, then bundles the plugin with esbuild. `pnpm test:smoke` builds `dist/cli.js` and drives it over stdio with the MCP SDK client (`test/cli.test.ts`); it needs port 38547 free, skips on a desktop where an agent session holds it, and always runs on CI.

Keep these in step:

- The port 38547 appears in `src/protocol.ts`, `plugin/manifest.json` and `plugin/ui.html`; the message cap (`src/protocol.ts`) and the handshake deadline (`src/bridge.ts`) are repeated in `plugin/ui.html`. A test checks they agree.
- The plugin sandbox has no crypto API, so `plugin/src/hmac.ts` implements HMAC-SHA256, and a test checks it against `node:crypto`.
- The tests check that the server serves `skills/figma-bridge/SKILL.md` as it is on disk; update the guide with any change to the tools' behaviour or limits.

## License

MIT
