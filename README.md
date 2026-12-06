# Figma MCP Bridge

An MCP server that lets AI agents (Claude Code, OpenCode, any MCP client) edit Figma files through the Figma Plugin API, the same API Figma's own `use_figma` tool runs scripts against. A development plugin runs in the open file in the Figma desktop app and talks to the server over a localhost WebSocket, so there is no MCP call quota: the only limits are Figma's own.

## How it works

```
agent ──stdio──> figma-mcp-bridge ──ws://localhost:38547──> plugin UI ──postMessage──> plugin sandbox (Plugin API)
```

Every agent session starts its own server process. The first one binds the port and becomes the hub that plugins connect to; the others connect to it, and one takes over when it exits. Each Figma file you want edited runs its own copy of the plugin.

## Tools

| Tool               | What it does                                                                                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `figma_status`     | Lists connected files and the session id of each.                                                                                                                                                                                                 |
| `figma_run_script` | Runs JavaScript in a connected file: the body of an async function with `figma` and `console` in scope. The returned value comes back as JSON (scene nodes become `{ id, name, type }`), with the `console.log` lines. Each run is one undo step. |
| `figma_export_png` | Renders a node to PNG and returns the image.                                                                                                                                                                                                      |

Scripts run with dynamic page loading, so use `figma.getNodeByIdAsync`, `figma.setCurrentPageAsync` and `page.loadAsync()` before reading another page, and `figma.loadFontAsync` before editing text.

## Setup

Requires Node 20 or later, pnpm and the Figma desktop app (development plugins cannot be imported in the browser).

```sh
pnpm install
pnpm build
```

1. Add the server to your agent, for example Claude Code:

   ```sh
   claude mcp add --scope user figma-bridge -- node /absolute/path/to/figma-mcp-bridge/dist/cli.js
   ```

   The first start creates the token file `~/.figma-mcp-bridge/token` (mode 0600).

2. In the Figma desktop app: **Plugins › Development › Import plugin from manifest…** and pick `plugin/manifest.json`.
3. Open the file to edit and run **Plugins › Development › Figma MCP Bridge**. Paste the token from `~/.figma-mcp-bridge/token` once; the plugin keeps it. Leave the plugin window open (you can collapse it) while agents work in the file.

## Security

- The server listens on 127.0.0.1 only.
- Every connection must send the token in its first message, or it is closed. Connections from web page origins are refused before that; the token is what actually authenticates, because a sandboxed iframe on any web page can also present the `null` origin the plugin uses.
- `figma_run_script` runs arbitrary code with full access to the open file. Anything that can talk to your agent can change or delete the file's content; Figma's version history is the undo of last resort.
- Layer names and text in a file are input to your agent. Treat files from others as untrusted.

## Limits that remain

These come from Figma, not from the bridge:

- The plugin must be running in each file, in the desktop app.
- A long synchronous script blocks the Figma editor until it finishes. The server stops waiting after the timeout you pass, but Figma cannot interrupt the script.
- Plan limits still apply through the Plugin API, for example the Starter plan's 3 pages per file and single variable mode per collection.

## Development

```sh
pnpm typecheck
pnpm test
pnpm format:check
```

The port 38547 appears in `src/protocol.ts`, `plugin/manifest.json` and `plugin/ui.html`; a test checks they agree.

## License

MIT
