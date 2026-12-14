# Agent Jake Browser MCP Server

An MCP (Model Context Protocol) server that enables AI agents to automate Chrome browser interactions.

## Overview

This server implements the MCP protocol to expose browser automation tools to AI agents like Claude. It works in conjunction with [agent-jake-browser-mcp-extension](https://github.com/SnakeO/agent-jake-browser-mcp-extension) to provide full browser control.

## Architecture

```
┌─────────────────┐     stdio      ┌─────────────────┐   WebSocket    ┌──────────────────┐
│   AI Agent      │◄──────────────►│   MCP Server    │◄──────────────►│ Chrome Extension │
│ (Claude, etc.)  │   JSON-RPC     │  (This project) │   port 8765    │                  │
└─────────────────┘                └─────────────────┘                └────────┬─────────┘
                                                                               │
                                                                               │ Chrome
                                                                               │ Debugger
                                                                               │ API
                                                                               ▼
                                                                      ┌──────────────────┐
                                                                      │   Browser Tab    │
                                                                      │  (Any website)   │
                                                                      └──────────────────┘
```

## Installation

```bash
git clone https://github.com/SnakeO/agent-jake-browser-mcp-server.git
cd agent-jake-browser-mcp-server
npm install
npm run build
```

## Usage

### With Claude Desktop

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "browser": {
      "command": "node",
      "args": ["/path/to/agent-jake-browser-mcp-server/dist/index.js"]
    }
  }
}
```

### With VS Code / Cursor

Add to your MCP settings:

```json
{
  "mcp.servers": {
    "browser": {
      "command": "node",
      "args": ["/path/to/agent-jake-browser-mcp-server/dist/index.js"]
    }
  }
}
```

### On Kubernetes

The server also runs as a pod, with the browser staying on your own machine —
useful when the agents that drive it already live in the cluster. Manifests and
the security contract that comes with them are in
[`deploy/k8s/`](deploy/k8s/README.md):

```bash
docker build -t <registry>/agent-jake-browser-mcp-server:<tag> .
# edit deploy/k8s/kustomization.yaml, configmap.yaml, ingress.yaml
kubectl apply -k deploy/k8s
```

Agents then reach it over streamable HTTP at
`http://agent-jake-browser.agent-jake-browser.svc:8000/mcp`, and browsers pair
from wherever they are.

One thing not to skip: in a pod the MCP endpoint cannot bind loopback, which is
the only thing protecting it on a laptop. `deploy/k8s/networkpolicy.yaml`
replaces that boundary and is part of the deployment, not an optional extra.

### CLI Options

```bash
node dist/index.js [options]

Options:
  --port <number>    WebSocket port for extension connection (default: 8765)
  --verbose          Enable verbose logging
  --help             Show help
```

## Several browsers, tokens and pairing

More than one browser can be attached at the same time. Each extension install
connects with its own `connectionId`, and every tool accepts an optional
`connection` argument choosing which browser runs the call. Without it the
server targets the most recently used connection, so single-browser setups keep
working exactly as before.

```json
{ "name": "browser_navigate", "arguments": { "url": "https://example.com", "connection": "chrome-office" } }
```

`browser_list_connections` answers with the live browsers (id, label, user agent,
last activity and which one is active) and is answered by the server itself, so it
also works while nothing is connected.

### Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `BROWSER_WS_HOST` | `127.0.0.1` | Bind address of the extension WebSocket. Set `0.0.0.0` when a reverse proxy reaches it from outside the container. |
| `BROWSER_WS_PORT` | `8765` | Extension WebSocket port. |
| `BROWSER_WS_TOKEN` | empty | Shared token required in the handshake (`?token=`). Empty disables static auth. |
| `BROWSER_ALLOW_PAIRING` | `false` | `true` also accepts tokens issued by the pairing web. Auth is on when this or the static token is set. |
| `BROWSER_TOKEN_STORE` | `/app/data/tokens.json` | JSON file where issued tokens live, so they survive a restart. Mount a volume for the path. |
| `BROWSER_EXTENSION_ZIP` | — | Archive served at `/download`; when unset, the published one in `BROWSER_EXTENSION_DIR`, else `/app/extension/agent-jake-browser-extension.zip`. |
| `BROWSER_EXTENSION_DIR` | `/data/extension` | Where the extension CI publishes `latest.json` and the zip: `GET /download/latest.json`, update check of the installed extensions. |
| `BROWSER_PUBLIC_WS_URL` | derived | Full `ws(s)://host/path` handed to the extension. Use it when the proxy mapping is not derivable from the request. |
| `BROWSER_WS_PATH` | `/` | Path advertised to the extension, for proxies that map the socket to a subpath. |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | `127.0.0.1` / `8000` | MCP streamable HTTP endpoint. |
| `BROWSER_PUBLIC_ORIGIN` | derived | Origin used to build the approval link returned by `/pair/start` and the one baked into `/install`. Set it when the proxy host is not derivable from the request. |
| `AGENT_BROWSER_OUT_DIR` | system temp dir | Where `browser_pdf` and tool results saved with `filename` write their files. |
| `AGENT_BROWSER_INSTALL_INSTANCE` | unset (legacy root) | Optional strict instance id `nas`, `fedora`, or `ari`. Initial downloads and `/install` target `$HOME/Downloads/agent-jake-browser/<id>` and embed the id in `config.json`. Invalid non-empty values fail closed. |
| `AGENT_BROWSER_SETUP_FILE` | unset | Path to the private per-instance JSON file that enables [LAN setup](docs/lan-setup.md). |
| `AGENT_BROWSER_DROP_DIR` | unset (file drops disabled) | Directory of files available to `browser_drop`. Files must be direct children, with no symlinks; maximum 8 files and 10 MiB total per call. Mount only files intended for browser upload. MIME data-only drops remain available with a 1 MiB limit. |
| `AGENT_BROWSER_ALLOW_UNSAFE_CODE` | unset (disabled) | Set exactly `1` to enable `browser_run_code_unsafe`, which executes arbitrary JavaScript in the MCP server process. Only use it with fully trusted MCP clients. |
| `AGENT_BROWSER_CONNECTION_LABELS` | unset | JSON map of `connectionId` to a friendly name (e.g. `{"259bc…":"mac"}`), so an MCP session can pick a paired browser by `id` or `name` instead of the global most-recently-used. |
| `AGENT_BROWSER_DEFAULT_CONNECTION` | unset (most recently used) | Connection `id` or `name` used when a session has not chosen one. |
| `AGENT_BROWSER_SECRET_ALIASES_FILE` | unset | Absolute path to a private JSON file with operator-provisioned aliases and destinations. |
| `AGENT_BROWSER_OP_BIN` | `op` | Trusted 1Password CLI binary or compatible wrapper, invoked without a shell as `op read <reference> --no-newline` with a 15-second limit. |
| `AGENT_BROWSER_GET_COOKIES_ENABLED` | unset (disabled) | Set exactly `true` to expose `browser_get_cookies`; URLs are restricted to the connected tab origin. |
| `OP_CONNECT_HOST` | unset | HTTP(S) origin of a 1Password Connect server (`http://host:8080`), without credentials, path, query or fragment. The `op` wrapper of the pod uses it for `browser_fill_secret`, and `browser_save_secret` writes through it. |
| `OP_CONNECT_WRITE_TOKEN` | unset | Connect token WITH write access, separate from the read-only `OP_CONNECT_TOKEN`. Without it `browser_save_secret` answers `SAVE_SECRET_NOT_CONFIGURED`. Seed it with `tr -d '\n'`. |
| `AGENT_BROWSER_SAVE_VAULTS` | unset | Comma-separated 26-character vault IDs `browser_save_secret` may write to (the in-pod wall behind the token's own scope). Empty means `SAVE_SECRET_NOT_CONFIGURED`. |
| `AGENT_BROWSER_1P_PASSKEY_RPIDS` | unset (feature off) | Comma-separated rpIds `browser_passkey` with `source: "1password"` may sign in to: the tab host must be one of them or a subdomain of one (`accounts.google.com` for `google.com`; `myshopify.com` is not `shopify.com`). Empty means `PASSKEY_1PASSWORD_DISABLED`. Production carries `google.com,shopify.com`; adding a site is Security's call (INFRA-1171). |

PDFs and network or console results written with a path must be direct children of
`AGENT_BROWSER_OUT_DIR` (or the system temp directory by default). Existing files
are never overwritten; choose a new name for each result. Secure file drops and
server-side output files currently require Linux (`/proc/self/fd`); they fail
closed on other platforms. Data-only drops and inline tool results still work.

`browser_network_request` returns metadata and headers by default. Only values
of `content-type` (MIME type only), `content-length` (digits only), and
`cache-control` (known directives only) remain visible; other header values
are redacted. Network URLs show only the origin, never the path, query,
userinfo or fragment. Request or response bodies require an explicit `part`
because they can contain credentials or private form data. Custom header names
can also carry private data, so use these tools only with trusted MCP clients.

### HTTP surface

| Route | Purpose |
| --- | --- |
| `POST /mcp` (plus `GET`/`DELETE`) | MCP streamable HTTP endpoint. |
| `GET /` | Small page with the install command, the download link, the pairing link and the live connection list. |
| `GET /install` | Signed installer for `curl -fsSL <origin>/install \| bash`; requires python3 and OpenSSL Ed25519 support, and verifies the exact signed ZIP file listing before staged installation. |
| `GET /download` | Serves the extension zip (`BROWSER_EXTENSION_ZIP`, else the published one). |
| `GET /download/latest.json` | The newest published extension build (`version`, `build`, `sha`, `publishedAt`); 404 when none. Installed extensions check it at startup and every 30 min. |
| `GET /download/update-files.json` / `.sig` | Signed release file listing and Ed25519 signature consumed by `/install`; 404 when the release feed is incomplete. |
| `GET /connections` | JSON: auth status, derived wsUrl and the current connections. |
| `POST /pair/start` | Extension registers a one-time code (`{otp, connectionId?, label?}`), valid 10 minutes. |
| `GET /pair` | Approval page, prefilled from `?otp=`. |
| `POST /pair/approve` | `{otp}` → `{token, wsUrl}`; `410` when expired, unknown or already used. |
| `GET /pair/status?otp=` | `pending` \| `approved` \| `expired`, with the token once approved. |

Pairing means each install gets its own token instead of sharing one secret: the
extension shows a code, a human approves it in the browser, and the issued token is
stored on disk and accepted by the WebSocket handshake afterwards.

### Download with the server address baked in

When `BROWSER_PUBLIC_WS_URL` is set, `/download` injects a root-level `config.json`
into the archive before sending it:

```json
{ "version": 1, "wsUrl": "wss://agent-browser.staticduo.com/ws" }
```

The template mounted at `BROWSER_EXTENSION_ZIP` stays read-only and untouched; the
patched archive is built in memory and cached until the template or the URL changes.
Without `BROWSER_PUBLIC_WS_URL` the template is served byte for byte, and no token is
ever written into the archive — authentication comes from pairing.

## Tools

### Navigation (4 tools)

| Tool | Description |
|------|-------------|
| `browser_navigate` | Navigate to a URL |
| `browser_go_back` | Go back in browser history |
| `browser_go_forward` | Go forward in browser history |
| `browser_reload` | Reload the current page |

### Page Inspection (1 tool)

| Tool | Description |
|------|-------------|
| `browser_snapshot` | Get ARIA accessibility tree snapshot of the page |

### Interaction (6 tools)

| Tool | Description |
|------|-------------|
| `browser_click` | Click on an element |
| `browser_type` | Type text into an input field |
| `browser_hover` | Hover over an element |
| `browser_drag` | Drag an element to another location |
| `browser_select_option` | Select an option from a dropdown |
| `browser_press_key` | Press a keyboard key or combination |

### Element Queries (5 tools)

| Tool | Description |
|------|-------------|
| `browser_get_text` | Get text content of an element |
| `browser_get_attribute` | Get an attribute value from an element |
| `browser_is_visible` | Check if an element is visible |
| `browser_wait_for_element` | Wait for an element to appear |
| `browser_get_cookies` | Read the tab's cookies via CDP `Storage.getCookies` (HttpOnly included; values are secrets — for scripts, not chat) |
| `browser_highlight` | Highlight an element for debugging |

### Tab Management (5 tools)

| Tool | Description |
|------|-------------|
| `browser_new_tab` | Open a URL in a new tab |
| `browser_list_tabs` | List all open browser tabs |
| `browser_find_tab` | Find open tabs whose title or URL contains a query |
| `browser_switch_tab` | Switch to a different tab |
| `browser_close_tab` | Close a browser tab |

### Utility (3 tools)

| Tool | Description |
|------|-------------|
| `browser_wait` | Wait for a specified time |
| `browser_screenshot` | Take a screenshot of the page |
| `browser_get_console_logs` | Get console log messages |

### Secrets (2 tools)

| Tool | Description |
|------|-------------|
| `browser_fill_secret` | Safely fill a configured credential alias in a session-owned tab. Returns and logs status only. |
| `browser_submit_secret` | Explicitly submit the same-origin POST form already filled in that tab. Returns status only. |
| `browser_save_secret` | Copy a value shown on the page (a TOTP seed, an API token) into a field of a 1Password item: `ref`/`selector`/`regex` pick it, `destination: {vault, item, field}` receives it, `type` is `concealed` (default) or `otp`, `template` wraps it, `overwrite` (default false) replaces a field that already has a value |

`browser_save_secret` asks the extension for the value through the internal message
`browser_read_secret` (never an MCP tool) and writes it with plain `fetch` to the Connect REST API
(`src/onepassword-connect.ts`): no subprocess, no file, no delete. The result is only
`{"saved":true,"destination":{...}}` (no value or length). Errors are `Error: CODE: fixed text`
(`SECRET_*` from the page, `SAVE_SECRET_*` from the server); neither the extension's message nor
Connect's body ever comes back. The tool is absent from the catalog and its handler refuses to read
the browser until a valid Connect origin, separate write token and vault ID allowlist are configured.
Regex uses RE2JS 2.8.6: at most 256 characters, with a capture group, without lookaround or backreferences.
The `template` is fixed text and never a secret (AgentGateway logs the call's arguments); the final
value is bounded to 4096 characters and OTP values are validated after expansion. Writes are serialized
locally per vault; an already submitted item version or a repeated absent title is rejected to avoid
local stale-cache overwrites. Item versions are retained in PUTs, but Connect's published API does not
guarantee atomic conflict checks against external writers: that requires live provider QA before
enabling writes. HTTP 409/412 is a fixed conflict error; other 4xx are sanitized rejections and never retried. `browser_get_text`, `browser_evaluate` and
screenshots can still read the same value from the page: this tool keeps it out of the transcript when
saving, it does not hide it.

### Connections (1 tool)

| Tool | Description |
|------|-------------|
| `browser_list_connections` | List the browsers attached to this server, answered without a browser |

### Plugins (2 tools, advertised only when configured)

Tools answered by another service through this server, so they take no `connection` and no `tabId`.
They appear in `tools/list` only when `PASEO_MCP_URL` and `PASEO_MCP_TOKEN` are set: advertising a
tool that cannot work is worse than not having it.

| Tool | Description |
|------|-------------|
| `delegar` | Launch an agent outside the browser (Claude CLI on paseo) and return once it is running |
| `delegar_estado` | Status of the agent that `delegar` returned |

## Example Usage

Once connected, the AI agent can use these tools:

```
AI: I'll help you fill out that form. First, let me take a snapshot of the page.
[calls browser_snapshot]

AI: I can see the form fields. Let me fill in your name.
[calls browser_type with ref="e12", text="John Doe"]

AI: Now I'll click the submit button.
[calls browser_click with ref="e15"]
```

## Development

```bash
# Install dependencies
npm install

# Build
npm run build

# Development with watch
npm run dev

# Run tests
npm test

# Type checking
npm run typecheck
```

## Project Structure

```
src/
├── index.ts           # Entry point
├── server.ts          # MCP server implementation
├── context.ts         # Extension communication context
├── ws-server.ts       # WebSocket server for extension
├── onepassword-connect.ts # Connect REST writer behind browser_save_secret
├── types.ts           # TypeScript type definitions
├── tools/             # Tool implementations
│   ├── index.ts       # Tool registry
│   ├── navigation.ts  # Navigate, back, forward, reload
│   ├── snapshot.ts    # ARIA snapshot
│   ├── interaction.ts # Click, type, hover, drag
│   ├── queries.ts     # Get text, attributes, visibility
│   ├── tabs.ts        # Tab management
│   └── utility.ts     # Wait, screenshot, console logs
└── utils/             # Utilities
    ├── logger.ts      # Logging
    └── port.ts        # Port management
```

## Tech Stack

- Node.js
- TypeScript
- MCP SDK (@anthropic/mcp-sdk)
- Zod for schema validation
- WebSocket (ws) for extension communication
- tsup for bundling

## Related

- [agent-jake-browser-mcp-extension](https://github.com/SnakeO/agent-jake-browser-mcp-extension) - Chrome extension that executes browser commands

## License

MIT - See [LICENSE](LICENSE)

### Private credentials over MCP

Use `browser_fill_secret` for passwords and configured secrets. The agent discovers operator-chosen aliases in the tool's `alias` input schema from `tools/list` and uses the alias named in the task or agent configuration. Choose names suitable for the tool catalog and transcript. The agent does not need to ask for or receive the password. Use a selector or a fresh top-frame ref from `browser_state` or `browser_snapshot`. Select a browser using `connection` and, for a web popup or another tab owned by the session, pass its `tabId`. Find a web popup after clicking its opener in the top frame of your own tab with `browser_click`, then list tabs for its ID.

Use the normal MCP client API. All names and coordinates below are synthetic:

```js
const { tools } = await client.listTools();
const fill = tools.find(tool => tool.name === 'browser_fill_secret');
if (!fill) throw new Error('Private credential tools are unavailable');
const aliasProperty = fill.inputSchema.properties.alias;
const aliases = aliasProperty.enum ?? [aliasProperty.const];
if (!aliases.includes('fixture-login')) throw new Error('The task alias is unavailable');

const target = { alias: 'fixture-login', connection: 'fixture-browser', tabId: 42 };
const result = await client.callTool({
  name: fill.name,
  arguments: { ...target, selector: '#password' }
});
if (result.isError) throw new Error('Private fill was refused');
// Call separately when the task authorizes sign-in.
await client.callTool({ name: 'browser_submit_secret', arguments: target });
```

On the HTTP server, set `AGENT_BROWSER_FILL_SECRET_ENABLED=true` and point
`AGENT_BROWSER_SECRET_ALIASES_FILE` at a private regular JSON file. Restart the candidate to reload
its catalog. Each alias binds an actual paired connection ID (see `browser_list_connections`), a
canonical exact origin including any non-default port, and a selector for one top-frame input.
The default input type is `password`. Use `"inputType": "text"` when an authorized single-line
credential field, such as a one-time code, uses that type. HTTPS and loopback HTTP are accepted.
Example operator configuration:

```json
{
  "fixture-login": {
    "connectionId": "11111111-2222-4333-8444-555555555555",
    "origin": "https://login.example.test",
    "selector": "#password",
    "source": { "type": "1password", "reference": "op://Fixtures/Example/Password" }
  },
  "fixture-code": {
    "connectionId": "11111111-2222-4333-8444-555555555555",
    "origin": "https://login.example.test",
    "selector": "#otp",
    "inputType": "text",
    "source": { "type": "file", "path": "/run/agent-jake/fixture-code" }
  }
}
```

Set the credential file and the alias configuration to mode `0600` or `0400` and keep parent
directories under operator control. The leaf must be a regular file. Symlinks and files writable
or readable by group or other users are refused. Credential values must be nonempty UTF-8 up to
16 KiB. Spaces and Unicode are preserved. CR, LF and NUL are rejected because single-line
inputs cannot preserve them. Create the file without a newline. The 1Password binary must honor
`--no-newline`. The process captures both output streams and reports a fixed failure without
including them. Provider references and filesystem paths are operator configuration only.
For a 1Password one-time password, use the field ID and append `?attribute=otp` to
the reference, for example `op://Fixture/Example/otp-field-id?attribute=otp`.
This requests the current code. An ordinary reference to a TOTP field may read its seed.

To migrate an older client, switch to a persistent HTTP MCP connection and use the
alias from `tools/list` as shown above. The previous enable flag alone no longer
advertises the tool. Provision the new alias file before switching clients. Calls
with `secretRef`, stdio calls and the legacy `op-personal://` bridge are retired.
For an extension installed via `/pair`, use the LAN setup flow in the extension
to obtain a bound token. After approval, reconnect and use the resulting connection
ID reported by `browser_list_connections` when configuring the alias. Legacy pairing
and shared tokens still support ordinary browser tools.

The extension verifies the current active top document and the live input before reading and
again before writing. A different document, window, input, connection or session loses the
authorization. The only supported popup is a web document in a browser tab or web popup window
opened by a top-frame click on a session-owned tab. Agent Jake's own side panel is browser UI
for configuring the agent, and extension UI, password-manager UI, iframes, stdio and older
extensions cannot receive private fills.

After a write attempt crosses into a document, its tab stays protected until closure. Read,
evaluate, click, capture, network inspection, and the internal save-secret reader cannot operate
on it. Tab listings suppress its title and URL, and the extension discards its console and
network events. Other tabs can still be inspected with ordinary DOM tools. The extension blocks
arbitrary code and file upload across the browser while any tab is protected. The configured
connection also blocks MCP evaluate, iframe evaluate/click, upload and cookie export before
a fill, to limit preinstalled readers. The HTTP candidate removes unrestricted server-side JavaScript when it
loads aliases. Submit explicitly using `browser_submit_secret` on the same tab and alias. It calls
the attached form's constraint validation and constructs its form data. For URL-encoded and
multipart forms with a same-origin POST and a same-window target, it sends the POST without
following redirects or navigating the tab. The acknowledgment indicates dispatch and contains
no response body. Use `browser_close_tab` when done. A
browser or worker restart can make a pending credential operation unavailable.
Claiming an eligible tab transfers permission for a fresh fill. A previous
session's submission grant stays with that session. Cancellation fences work
that has yet to reach the next dispatch boundary. It cannot undo a write
already delivered to the document or a POST already dispatched.

Keep this HTTP listener private. The direct `/mcp` endpoint has no client authentication; expose
it only through an authenticated gateway restricted to clients entitled to all configured aliases,
or to trusted local clients on a private host. Use a dedicated, trusted browser profile and a
bound pairing token. Use WSS for a remote extension. The trusted HTTP server and paired extension
handle the value in memory. MCP calls and transcripts can contain alias, field, target and status,
and contain no value from this flow. The receiving page can read, log, transform, transmit or
persist the credential. Any separate browser control, extensions, host access, telemetry outside
Agent Jake, or code that the page already runs remain subject to the deployment's own trust
boundary. A page that echoes or shares a credential with another document can expose it there.
The tool does not store a credential or put it on the clipboard.

For the synthetic browser and MCP check, build both worktrees, then run from the server worktree:
`TMPDIR=/dev/shm xvfb-run -a node tests/private-fill.e2e.mjs`. Set `AJB_TEST_EXTENSION` if the compiled
extension is not in the sibling `extension/dist` directory.

### StaticDuo runtime safety

`AGENT_BROWSER_FILL_SECRET_ENABLED` enables the private-credential catalog only when exactly `true` and there is a valid alias file. The default is off.
`AGENT_BROWSER_OP_BACKEND` selects `connect` (read-only Connect) or `service-account` (`op read`).
`BROWSER_TRUSTED_PROXY_IPS` is the comma-separated literal IP allowlist for forwarding headers.
`BROWSER_TRUST_PROXY` set to `true` trusts forwarding headers only while browser authentication is enabled.
Keep `BROWSER_PUBLIC_WS_URL` and `BROWSER_PUBLIC_ORIGIN` instance-specific (Main, Ari, Fedora); Ari may use `/browser-ws`.
`BROWSER_EXTENSION_DIR` mounts the signed release bundle directory. `/download/artifact.zip` serves its ZIP unchanged; `/download` adds runtime `config.json` for initial installation.

### Separate local installations

Set `AGENT_BROWSER_INSTALL_INSTANCE` independently on each server to `nas`, `fedora`, or `ari`, then use that server's `/download` or `/install` URL. Each installation is isolated under `$HOME/Downloads/agent-jake-browser/<id>` and retains its own `config.json`. The neutral `/download/artifact.zip` remains byte-identical for signed updates.

For migration, install each instance once with its id. Existing legacy configuration is preserved and receives the missing `installInstance` identity; a configuration carrying a different identity is rejected. Keep the legacy root only for a single legacy installation: it refuses to move or back up a parent containing `nas`, `fedora`, or `ari` directories.
