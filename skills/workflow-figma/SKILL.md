---
name: workflow-figma
description: 'Reading Figma design files through the figma_outline, figma_inspect and figma_render tools, and reading or editing a Figma Slides deck or any Figma file in the browser, with licensed fonts and their stand-ins. Load when a request contains a figma.com link or asks about a design: finding a screen or its copy, exact specs (text, colors, fonts, spacing, components), exporting screens as images, a visual overview of a flow, implementing a screen in code from its design; and when a Figma tool fails.'
last_verified: '2026-11-10'
---

# Figma Workflow

## Purpose

Three tools read Figma through its REST API with a personal access token. They are built to answer design questions in few calls and few tokens: the pasted URL works as input, output is compact text with real node ids, and results end with a `next:` line naming the follow-up calls (a search that finds nothing says how to widen it instead). This skill carries the order to call them in, the recipes for the common requests, and the traps a fresh session would otherwise rediscover.

| Tool            | Answers                                                                                    | Cost                                     |
| --------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------- |
| `figma_outline` | What is in this file, page or section; where is the screen with this name or copy          | Small text, cached 10 minutes            |
| `figma_inspect` | Exact copy, colors, type styles, fonts, layout and components of one screen or element     | ~1-3 KB text per screen, cached          |
| `figma_render`  | Image files, one per node; optionally attached to the result or described by a cheap model | Images only when you attach or open them |

## Setup

- **Token.** The three tools need a Figma personal access token with the `file_content:read` and `file_metadata:read` scopes. A missing or refused token fails with `AUTH_MISSING` or `AUTH_INVALID`, and the error says the same as this:
  - With the human present, call `figma_login`. It returns at once with an `attemptId` and what the human does: create a token in Figma (Settings > Security > Personal access tokens) and paste it into the page that opened in the browser. Never ask for the token in the chat. Then call `figma_auth_status` with the `attemptId` until the attempt is no longer `pending`.
  - A worker without the human never calls `figma_login`: it stops and reports BLOCKED, naming `figma_login` as the human's step.
  - A `refused` or `failed` attempt says why: Figma refused the token or a scope is missing, or the pasted value was the bridge token or held a space. Tell the human, and call `figma_login` again for a new attempt. `figma_login_cancel` with the `attemptId` ends an attempt the human abandons.

  Figma checks the token before it is stored, and the tools read it on every call, so no restart is needed. `figma_auth_status` with `checkCredential: true` says whether the stored token still works; `figma_logout` forgets it and says where to revoke it. It is a different token from the bridge token in `~/.figma-mcp-bridge/token` that the Figma plugin asks for: these three tools need neither the plugin nor the Figma desktop app. Tokens expire after at most 90 days; an invalid or expired one fails with `AUTH_INVALID`.

- **Aliases (optional).** A project can name its files in `.opencode/config/figma.json`, in the folder the MCP client starts the server in, so calls stay short:

  ```json
  {
    "files": { "main": "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Example---Main-File" }
  }
  ```

  Then `file=main` works anywhere in that project. The file is re-read on every call.

- **Cache.** API responses and renders live under `~/.misha-figma/cache/<fileKey>/` (override with `FIGMA_CACHE_DIR`, an absolute path). Every inspect result, and every outline that is not a search, prints a `raw:` path to the cached JSON; read it with `jq` for anything the formatted output leaves out instead of calling the API again.

## Inputs

- `file` (every tool): the Figma URL exactly as the user pasted it, a bare file key, or an alias. The URL's `node-id` is used as the node when no `node` is passed, and by `figma_render` when it gets neither `nodes` nor `parent`. After the first call, reuse the short ref the output prints (`file=main` or the key).
- `node` (`figma_outline` and `figma_inspect`; `figma_render` takes `nodes`, a comma-separated list, or `parent` instead): an id in either form, `1234-5678` (URL form) or `1234:5678` (API form). Instance-internal ids such as `I1234:5690;210:37` are valid too.

## Call order

1. `figma_outline` with the URL. Without a node-id it gives the file overview (folder, last editor, pages with their child counts). With one it lists that node's children.
2. Drill down with `figma_outline node=<section id>` until the output shows screens. Screens are grouped by size (`FRAME 390×844 ×12`) with an `ids:` line; singletons of odd sizes are usually headers, banners or legends. Quoted `notes:` are designer annotations and often carry specs (timings, "copy to be confirmed").
3. Then either `figma_inspect node=<screen id>` for the spec, or `figma_render` for images.

Results end with a `next:` line; follow it.

When the user describes a screen instead of linking it, skip the drilling: `figma_outline file=<ref> node=<page or section id> query="<copy or name>"` returns up to 40 matches, each with the screen that contains it, and says how many there were in all.

## Recipes

**Project overview.** `figma_outline file=<url without node-id>`. For a single page, `figma_outline file=<url>` when the link points at a page.

**Export a flow, one image per screen.** Outline the section, read the size of the screen group, then `figma_render file=<ref> parent=<section id> size=390x844 scale=2`. Files are named `NN-name-id.png` in canvas reading order in one folder; the output ends with the `open "<folder>"` command to hand the user. Scale 2 is for human review; scale 1 is enough for you.

**Find the screen that shows some copy.** `figma_outline file=<ref> node=<page id> query="reset password" depth=8`. Search walks names and text down to `depth` (default 4, max 8). Searching without a node only covers pages, sections and top-level frames.

**Spec a screen for implementation.** `figma_inspect file=<ref> node=<screen id>`. Read the tokens header first: colors and type styles with their Figma style names and usage counts, plus the font families. Then the elements in reading order, each with position `@x,y` relative to the screen, text, CSS-ready values (hex, `linear-gradient(180deg, ...)`, `flex column gap 12 pad 20/16/32/16`, `radius 8`, `shadow x y blur #hex`) and prototype links (`→ navigate 123:456`, `→ change to 45:678`).

**Open a component.** Instances collapse to one line: component set and variant (`Chip {State=Selected, Size=M}`), own fill and radius, and up to three labels with their styles. Pass `expand=<instance id>` to walk inside one. An instance with more texts than that (a keyboard, a list) shows their count and the first of them.

**Quick visual overview of a flow.** `figma_render file=<ref> nodes=<ids line> describe="<question>"`. A cheap vision model (by default `claude-haiku-5-5` in Claude Code and `openai/gpt-6-astra` in OpenCode, at `medium` effort; other clients pass `describeModel`) answers in text and refers to screens by node id; no image reaches your context. Batches of ten run in parallel, so a 14-screen flow comes back as two separately written parts.

**Look at a screen yourself.** `figma_render ... includeImages=true` attaches up to six images to the result. In Claude Code you can also open any rendered path with Read. Do this when the user asks you to look, when visual fidelity matters, or when comparing against a build.

**Design to code.** Inspect the screen, take tokens and layout from the inspect output, and render it once with `includeImages=true` to check composition. A design system's tokens (variables) and text styles belong in the code once, generated from the file rather than retyped per screen; over REST, variables are Enterprise-only, so read them through the plugin with `figma_design_tokens` (`figma-bridge`, Reading a Design for Code). Fonts named in the tokens (a product's custom display and text faces, for example) may be licensed; say so and pick a stand-in rather than assume they load.

## Data versus vision

| Need                                                   | Use                                               |
| ------------------------------------------------------ | ------------------------------------------------- |
| Exact copy, colors, fonts, spacing, component variants | `figma_inspect` (design data, exact, no vision)   |
| The gist of a flow, which screen shows something       | `figma_render describe=` (cheap model, text only) |
| How it looks, visual checks, the user asks you to look | Render, then view (`includeImages=true` or Read)  |

Never take a hex value, font or piece of copy from a vision answer when inspect can give the real one.

## Reading the file

- Figma returns children in z-order; the tools re-sort them into canvas reading order (rows top to bottom, each row left to right).
- Sections mix screens with annotations: arrows (VECTOR, counted as "not listed"), TEXT notes, and header or legend instances of odd sizes. Group by size to find the screens.
- UI states are usually separate frames with the same name (an empty and a filled "Address" screen). Inspect both when states matter.
- Hidden layers are skipped everywhere. `includeHidden=true` on outline lists them with the unnamed shapes.
- Layer names are the designer's and can mislead (a text layer named `12` holding "Jordan"); trust `characters` over names.

## Errors and limits

- **Too large.** Every API response is capped at 30 MB (render downloads are not); a whole page fetched at full depth reached ~89 MB. `figma_inspect` refuses pages and sections, but only after fetching the node whole, so inspecting a large page can hit the cap first. Outline the page and target a section or screen.
- **Rate limits.** File, node and image reads share Figma's strictest tier (roughly 10-20 per minute below Enterprise). A short `Retry-After` is waited out once; a long one fails with `RATE_LIMITED`, the plan tier and whether the seat is View/Collab ("low"); on a Starter plan with a view seat the wait has run to about 32 hours. Cached results stay usable; do not pass `shouldRefresh` while rate limited. When the file is open in the Figma desktop app with the bridge plugin, read it through the plugin meanwhile, none of which counts against the REST limit: `figma_design_tokens` for variables and styles, `figma_layer_tree` for a screen's layers in place of `figma_inspect`, and `figma_export_pngs` for images in place of `figma_render` (`figma-bridge`, Reading a Design for Code).
- **Auth.** `AUTH_MISSING` or `AUTH_INVALID` means the personal access token is absent, expired or missing a scope the tools need: stop, and sign in again as Setup says (`figma_login` with the human present, BLOCKED in a worker). `FORBIDDEN` means the token's account cannot open that file, or the token lacks a file scope.
- **Not found.** Node ids come from outline output or the URL; a typo returns `NOT_FOUND`.
- **Render limits.** At most 50 nodes per call; `includeImages` and `describe` need png or jpg. A node Figma cannot render (empty or invisible) is listed as failed without failing the rest.
- **Slides files.** A `figma.com/slides/...` link fails with `VALIDATION_ERROR`, saying the REST API does not serve this file type: it serves design files only, and no endpoint writes file content at all (its write scopes are comments, dev resources, webhooks and, on Enterprise, variables). See Figma Slides and Editing below.

## Figma Slides and Editing

Changing a design file open in the Figma desktop app goes through this server's `figma_run_script` and `figma_export_png`, with the Figma MCP Bridge plugin running in the file (the `figma-bridge` skill). Reading a Slides deck, and working in a file in the browser, needs browser tooling this server does not have: the `tab_*` tools, under `workflow-macos-automation` (its Canvas Apps in the Browser section has the procedure: thumbnails and panels by ref, the canvas by `tab_screenshot` and point clicks, text by `tab_type` without a ref).

- Find the deck's tab with `tab_list`; the slide thumbnails in the left panel are DOM buttons ("Slide 6"), and right-clicking one opens a menu with Duplicate. A duplicate lands right after its slide, so new slides in a given order need no thumbnail drags.
- Find a slide by its title in a screenshot, not by its number: colleagues edit decks live (their avatars show in the top right), and a slide's number shifts when one is added above it.
- A deck's template fonts are often licensed ones the account lacks (a company template's brand faces). Editing such text opens a "Missing font" dialog; the toolbar's "Missing fonts" button opens the same replacement for the whole file. Replace a font only when the human asked for available stand-ins (free faces of the same width and style come closest, such as Inter for a geometric sans), since it changes every slide.

## Anti-patterns

- Calling the Figma REST API with curl when a tool covers the request, or re-fetching data a `raw:` path already holds
- Rendering a whole section as one composite image to read its screens; render per screen instead
- Reading copy, colors or fonts off an image instead of inspecting
- Attaching images to your own context for a question a `describe=` answer or an inspect covers
- Inspecting a page or section, or outlining with a high depth on a whole page
- Retyping the long URL on every call instead of the short ref the output prints
- Assuming licensed fonts from the tokens are available to the build
- Replacing a deck's template fonts without the human asking - the replacement changes every slide of a shared deck
