# misha-figma

An MCP server that lets AI agents read and edit Figma files. It reads the supported design files your Figma account can open through Figma's REST API, and edits files open in the Figma desktop app through a development plugin and the Plugin API, the same API Figma's own `use_figma` tool runs scripts against, with no MCP call quota. It works in Claude Code, OpenCode, Codex, Antigravity CLI and any other MCP client that speaks protocol revision 2026-07-28. The repository is `figma-mcp-bridge`; the server and package are `misha-figma`.

- **Installing it for your agent?** Follow [Setup](#setup).
- **Wondering how agents use the tools?** Read the usage guides, [`skills/workflow-figma/SKILL.md`](skills/workflow-figma/SKILL.md) for reading and [`skills/figma-bridge/SKILL.md`](skills/figma-bridge/SKILL.md) for the plugin tools, editing and reading a design for code, which the server links into your agents' skill folders.
- **Changing the server?** See [Development](#development).

## How it works

```
agent ──stdio──> misha-figma ──HTTPS──> api.figma.com                                           (reading tools)
                             ──ws://localhost:38547──> plugin UI ──postMessage──> Plugin API    (plugin tools)
```

The reading tools call Figma's REST API with a personal access token and need no app running. The plugin tools need the desktop app: every agent session starts its own server process, the first one binds the port and becomes the hub that plugins connect to, the others connect to it, and one takes over when it exits. Each Figma file you want edited runs its own copy of the plugin.

## Tools

| Tool                  | What it does                                                                                                                                                     | Needs                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `figma_outline`       | Outlines a file, page or section from a pasted URL, or finds a screen by name or copy.                                                                           | Personal access token       |
| `figma_inspect`       | Returns the exact spec of one screen or element: copy, colors, type styles, fonts, layout and components.                                                        | Personal access token       |
| `figma_render`        | Renders nodes to image files, and can attach them or have a vision model describe them.                                                                          | Personal access token       |
| `figma_status`        | Lists the connected files with the session to pass to the other tools, or says why none is connected and what to do.                                             | Nothing                     |
| `figma_run_script`    | Runs Plugin API JavaScript, given as `code` or read from `codeFile`, in a connected file and returns its value as JSON, with its `console.log` lines.            | Desktop app with the plugin |
| `figma_export_png`    | Renders a node of a connected file to PNG and returns the image, or writes it to `outFile`.                                                                      | Desktop app with the plugin |
| `figma_design_tokens` | Reads the local variables per mode, as written and resolved through their aliases, with their CSS names, and the local text, effect and paint styles.            | Desktop app with the plugin |
| `figma_layer_tree`    | Reads one node's layer tree for code: positions, sizes, paints by hex or variable, auto layout, text styles, and instances by component, variant and properties. | Desktop app with the plugin |
| `figma_export_pngs`   | Writes several nodes of a connected file as PNG files into a folder, one export command per node, listing each file and each failure.                            | Desktop app with the plugin |
| `figma_login`         | Opens the page in your browser where you paste a personal access token, and returns at once.                                                                     | You, at the browser         |
| `figma_auth_status`   | Says how a sign-in went and, when asked, whether the stored token still works.                                                                                   | Nothing                     |
| `figma_login_cancel`  | Ends a sign-in that is waiting for you.                                                                                                                          | Nothing                     |
| `figma_logout`        | Forgets the stored token and says where to revoke it in Figma.                                                                                                   | Nothing                     |

`figma_run_script` takes the script as `code` (`{"code": "return figma.currentPage.name", "timeoutSeconds": 10}`) or, for a large or generated script, as `codeFile`, an absolute path to a UTF-8 file it reads on every call (`{"codeFile": "/tmp/build-page.js", "timeoutSeconds": 120}`), so the agent does not write the script out as tool input. `figma_export_png` with `outFile`, an absolute `.png` path (`{"nodeId": "12:34", "scale": 1, "outFile": "/tmp/page.png", "timeoutSeconds": 60}`), writes the PNG there and returns only the path, the pixel size and the byte count, for a program to compare rather than the model to look at.

The three design tools read a file open in the desktop app for code without the REST API, so they work while it is rate limited and below the Enterprise plan its variables endpoint needs. They run fixed read-only scripts through the plugin and return compact JSON: `{"timeoutSeconds": 60}` for the tokens, `{"nodeId": "12:34", "depth": 2, "timeoutSeconds": 60}` for a layer tree (without `depth`, the whole subtree), and `{"nodeIds": ["12:34", "12:56"], "scale": 2, "outDir": "/tmp/screens", "timeoutSeconds": 120}` for PNG files named `<name slug>-<id>.png`, replacing files of those names.

A reading tool that has no token, or whose token Figma rejects, tells the agent to call `figma_login` while you are there, and an agent working without you to report that it is blocked. A plugin tool with no connected file says to run the plugin in the desktop app. Each plugin window runs one command at a time, so a second command for the same file fails as busy until the first finishes.

The usage guides cover the rest: the call order and recipes for reading, signing in, how scripts run and what they return, undo, what each failure means, and recovery. Every start of the server links them into the skill folders Claude Code, OpenCode, Codex and Antigravity read, as the skills `workflow-figma` and `figma-bridge`, and its instructions name them. The kit's README has [where the links go and what happens when a name is taken](https://github.com/dumdummisha/mcp-kit#skills-and-commands-in-the-clients).

## Setup

Requirements: macOS or Linux (the token and sign-in files rely on POSIX permissions), Node 24 or later (`engines.node` in `package.json`, the floor of the mcp-kit library it is built on) and pnpm. The reading tools need a Figma account that can open the files, and signing in needs a desktop browser on the same computer. The plugin tools need the Figma desktop app (development plugins cannot be imported in the browser). Vision descriptions from `figma_render` run `claude` or `opencode`, signed in, from the `PATH` your MCP client starts the server with, and `ffmpeg` from that `PATH` too when a rendered image is larger than 1080 pixels on its longest edge, since it is scaled down first. Saving or attaching renders needs none of them.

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

3. For the reading tools, ask your agent to sign in to Figma; it calls `figma_login`, and a page titled "Figma personal access token" opens in your browser. In Figma, open **Settings › Security › Personal access tokens**, generate a token with the `file_content:read` and `file_metadata:read` scopes, paste it into the page and press **Send**. The page encrypts the token before it leaves the browser, and the server on your computer has Figma check it before storing it in `~/.misha-figma/sign-in/`. The agent reads the outcome with `figma_auth_status`; the tools read the token on every call, so no restart is needed.

   If the sign-in fails, the agent tells you why: Figma refused the token, a scope is missing, or the pasted value was the bridge token or held a space. Ask it to call `figma_login` again and paste a new token. A sign-in you walk away from waits until the agent calls `figma_login_cancel` or the session ends.

4. For the plugin tools, in the Figma desktop app, choose **Plugins › Development › Import plugin from manifest…** and pick `plugin/manifest.json`.
5. Open the file to edit and run **Plugins › Development › Figma MCP Bridge**. Paste the bridge token from `~/.figma-mcp-bridge/token` once (on macOS, `pbcopy < ~/.figma-mcp-bridge/token` copies it); the plugin keeps it. The server creates that token on its first start. Leave the plugin window open (you can collapse it) while agents work in the file.
6. On macOS, turn off App Nap for Figma, then quit and reopen it: `defaults write com.figma.Desktop NSAppSleepDisabled -bool YES`. With App Nap on, macOS throttles Figma whenever another app is in front, and a script waiting on Figma's own async calls stalls with Figma at 0% CPU: measured, steps that take seconds took over an hour. With it off, the same script ran as fast in the background as in front (about 800 font loads and main-component reads in 2.1 s either way).

The two tokens are separate: the personal access token lets the reading tools call Figma's API, and the bridge token lets the plugin and the server prove themselves to each other. Neither replaces the other.

After updating the server, restart every agent session that runs it at the same time: sessions share one hub, and a hub from an older version can drop requests from a newer session.

### Environment and files

| Name                          | What it is                                                                                                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `FIGMA_CACHE_DIR`             | Optional environment variable: an absolute folder for the reading tools' cache instead of `~/.misha-figma/cache`. Set it in the client's entry. |
| `~/.misha-figma/sign-in/`     | The personal access token and the state of its sign-in, written through `figma_login`.                                                          |
| `~/.misha-figma/cache`        | Figma's API responses and rendered images.                                                                                                      |
| `~/.figma-mcp-bridge/token`   | The bridge token the plugin asks for, created at the first start.                                                                               |
| `.opencode/config/figma.json` | Optional file aliases (`{ "files": { "main": "<Figma URL>" } }`), read from the folder the MCP client starts the server in.                     |

### Approvals

`figma_status`, `figma_outline`, `figma_inspect`, `figma_design_tokens`, `figma_layer_tree` and `figma_auth_status` are marked read-only, `figma_render` writes image files, `figma_login` and `figma_login_cancel` change the sign-in, and `figma_run_script`, `figma_export_png` (whose `outFile` replaces a file), `figma_export_pngs` (which replaces files of the same names in `outDir`) and `figma_logout` are marked destructive. Your client and its permission rules decide whether it asks before running a tool:

- **Codex** runs the read-only tools without asking and asks before the others in an interactive session. Headless `codex exec` cannot ask, so it cancels those calls before they reach the server. For trusted headless runs, set `approval_mode = "approve"` under `[mcp_servers.misha-figma.tools.figma_run_script]` in `~/.codex/config.toml`, or `default_tools_approval_mode = "approve"` under `[mcp_servers.misha-figma]` for every tool of the server.
- **OpenCode** turns on Code Mode for each server by default: the model reaches the tools through code execution, and per-tool permission rules (such as one for `misha-figma_figma_run_script`) do not apply to them. Add `"codemode": false` to the server's entry when you rely on those rules.
- **Antigravity CLI** permission rules name a tool as `mcp(misha-figma/figma_run_script)`, or every tool of the server as `mcp(misha-figma/*)`.

## Security

- The server listens on the loopback addresses only, and refuses connections from web page origins before the handshake.
- Both ends of every plugin connection prove they know the bridge token with an HMAC challenge-response; the token itself never crosses the socket.
- The plugin and other sessions relay nothing, and the plugin does not even name its file, until the server on the port has proved itself. A different program that takes the port first learns nothing and cannot send the plugin commands.
- The hub holds the port on both loopback addresses `localhost` resolves to (127.0.0.1 and ::1), and no session becomes the hub while another program holds either, so nothing can sit on the second address between the plugin and the server.
- The bridge token file, the sign-in folder and their contents must belong to you and be private (modes 0600 and 0700, with no access control list granting other accounts access). Otherwise the tools that need that token refuse to use it and say why, because a token other accounts could read may already be exposed.
- The personal access token never passes through the agent: you paste it into a page opened from a private file, which sends it sealed to the server on 127.0.0.1, and no tool result carries it.
- To get a new bridge token, stop every agent session that runs misha-figma (each keeps the token it read), delete `~/.figma-mcp-bridge`, start a session to create a new token, and paste it into the plugin. To replace the personal access token, ask the agent to call `figma_login` and paste the new one; `figma_logout` forgets the stored token and says where to revoke it in Figma.
- `figma_run_script` runs arbitrary code with full access to the open file and to the plugin's own storage, which holds the bridge token. Anything that can talk to your agent can change or delete the file's content, and choosing a session selects a file but does not limit what a script can do. Figma's version history is the undo of last resort.
- Layer names, text and designer notes in a file are input to your agent, whichever tool returns them. Treat files from others as untrusted.

The server assumes one person uses the computer. Any program under your own account can read the token files and the sign-in folder. On a computer shared by several user accounts, a program under another account that takes the port before an agent session starts could relay the plugin's connection and read or alter what passes through it. Messages after the handshake are not signed or encrypted.

## Limits

From Figma:

- The plugin must be running in each file, in the desktop app.
- A long synchronous script blocks the Figma editor until it finishes, and Figma cannot interrupt a running script.
- On macOS, App Nap throttles Figma while it is in the background unless it is turned off (Setup, step 6); a throttled script can run for hours and keeps the file busy meanwhile.
- Plan limits still apply through the Plugin API, for example the Starter plan's 3 pages per file and single variable mode per collection.
- The REST API rate-limits file, node and image reads by plan and seat. The reading tools wait out a short `Retry-After` once and otherwise report the limit; cached responses stay usable.
- The REST API serves design files only, so the reading tools cannot open a Figma Slides deck, and no REST endpoint writes file content.

From the server:

- A WebSocket message, a command or its result, is capped at 100 MiB (the `ws` library's default, `MAX_MESSAGE_BYTES` in `src/protocol.ts`). The plugin refuses to send a larger result and says whether the command finished. A script read from `codeFile` still travels as one message, so the server refuses a file whose command would pass the cap before sending it.
- Each MCP response must fit in one stdio line of the MCP SDK client (its 10 MiB read buffer less a 64 KiB reserve, `MAX_LINE_BYTES` from [mcp-kit](https://github.com/dumdummisha/mcp-kit)). A larger one comes back as an error that says what to do instead, such as exporting at a smaller scale or to `outFile`, returning less, or reading a child of a layer tree. A script from `codeFile` saves only the tool input; its result still has to fit.
- The reading tools bound what one call fetches, renders and returns (`src/rest/config.ts` holds each bound with its reason); the workflow guide lists them for agents.

From the caller and the MCP client:

- `timeoutSeconds`, required on every plugin tool but `figma_status`, sets how long the bridge waits for Figma; for `figma_export_pngs` it covers the whole batch. Your MCP client may stop waiting sooner (Antigravity CLI 1.5.25 after 180 s and Codex CLI 0.174.0 after 300 s, as measured). Either way a script that is still running keeps running in the file.
- Your MCP client may also save a long result to a file and give the model only its path. The bridge guide lists each client's wait and result-size limits.

## Development

```sh
pnpm typecheck
pnpm test
pnpm test:smoke
pnpm format:check
pnpm build
```

The tests run on the Node versions Vitest 5 supports (`^22.12.0 || ^24.0.0 || >=26.0.0`), which leaves out Node 25 of the runtime range. CI (`.github/workflows/ci.yml`) runs them on Node 24. Serving and shutdown, the command line, the sign-in and its page, the result size limit, linking the guides into the clients' skill folders, the private-file checks, the vision reader and the test helpers come from [mcp-kit](https://github.com/dumdummisha/mcp-kit), pinned by commit in `package.json`; its own tests cover them, the access control list check on macOS included. `pnpm build` runs the kit's `mcp-kit-build`, which bundles `dist/cli.js`, then bundles the plugin with esbuild. The reading tools' and the sign-in's tests run against a local stand-in for Figma's REST API, the kit's fake browser and fake `claude` and `opencode` programs, so they call neither Figma nor a model and open no browser. `pnpm test:smoke` builds `dist/cli.js` and drives a staged copy of what `files` in `package.json` lists (`dist/`, `skills/` and the plugin's three files) over stdio with the MCP SDK client (`test/cli.test.ts`), checking that the staged plugin's manifest finds its files; it needs port 38547 free, skips on a desktop where an agent session holds it, and always runs on CI.

Keep these in step:

- The port 38547 appears in `src/protocol.ts`, `plugin/manifest.json` and `plugin/ui.html`; the message cap (`src/protocol.ts`) and the handshake deadline (`src/bridge.ts`) are repeated in `plugin/ui.html`. A test checks they agree.
- The plugin sandbox has no crypto API, so `plugin/src/hmac.ts` implements HMAC-SHA256, and a test checks it against `node:crypto`.
- The tests check that both guides in `skills/` load under their folder names; update the guides with any change to the tools' behaviour or limits.

## License

MIT
