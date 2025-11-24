## HTTP Bloke

Lightweight VS Code extension that treats `.http` files like a mini collection runner. It scans your workspace, builds a tree of requests, and opens a rich panel where you can tweak the method, URL, headers, body, and fire the call without leaving the editor.

### How it works
- The **HTTP Bloke** activity bar icon opens the *Collections* tree.
- All `.http` files are parsed into requests (split by `###`). A leading comment line (`# My Name`) becomes the request name; otherwise we fall back to `METHOD URL`.
- Tree groups: roots ➝ folders ➝ `.http` file ➝ requests.
- Selecting a request opens a rich runner: editable name, method, URL, query params, headers, body, and a live response view with status, latency, size, headers, and pretty/indented body output.
- Variables and chaining: `@var = value` lines are supported, as well as templating via `{{var}}` in URL/headers/body. Named requests (`# @name session`) are stored so expressions like `{{session.response.body.SessionId}}` resolve against prior responses once you've run the named request.
- File display name: add `# @name Friendly File Name` at the top of a file to show a friendly label in the tree. Leading `#` comment lines before the first request show as the file description tooltip.
- Request descriptions: comment lines before the method in a block become the request description (tooltip + runner subtext).
- Method icons: request nodes show method-specific icons (GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS).
- Variable sidebar: the Vars tab shows currently resolved variables and lets you add per-run overrides; missing placeholders are surfaced immediately and requests won’t send until they’re resolved.

### Commands
- `HTTP Bloke: Refresh Tree` (`httpbloke.refresh`) – Rescan `.http` files.
- `HTTP Bloke: Open Request` (`httpbloke.openRequest`) – Open a request from the tree or command palette.
- `HTTP Bloke: Sort Requests by File Order/Alphabetically` – Global toggle for request ordering (use File Order for drag/drop reordering).
- `HTTP Bloke: Pin/Unpin Request` – Pin favorites to the top of a file’s request list.
- `HTTP Bloke: Edit File Variables / Add Request` – Right-click a file node to manage `@var` lines and append new requests from a panel.

### Development
```bash
npm install
npm run compile
# Press F5 in VS Code to launch the extension host.
```
The repo includes `.vscode/launch.json` with a ready-to-run **Run Extension** config (uses `npm run compile` as a pre-launch task). If you prefer live rebuilds, run `npm run watch` in a terminal and remove the preLaunchTask from the launch config.

### Scanning additional folders
Set `"httpbloke.additionalRoots"` to an array of folders to scan outside your current workspace (absolute or workspace-relative). Example:
```json
{
  "httpbloke.additionalRoots": [
    "/Users/js/code/worktrees/visma.administration/tremendous/Source/BFS"
  ]
}
```
You can mix workspace folders and extra roots; the tree will show each root as its own top-level group.

### Edit in source
- From the tree context menu choose **HTTP Bloke: Open Source**.
- From the request panel, use the **Open source** button to jump to the original `.http` block. The selection is positioned at the start of the request block for direct editing.

### Panel editing helpers
- Name, method, URL, query params, headers, and body are all editable before sending. Query params are managed separately and appended to the URL on send.
- `Pretty JSON` reformats the body for readability (does not alter on-disk files).
- Tabs keep params/headers/body/response tidy; status/latency/size and headers are shown with the response body rendered prettily when possible.
- Drag/drop: works when global sort is “by file order”. Drag requests within the same file to reorder; the `.http` file is rewritten in the new order.
- File panel: clicking a file opens a panel to edit file-wide `@var` entries and append a new request without leaving the UI.
- Vars tab shows resolved variables, highlights missing placeholders, and supports per-run overrides. Missing placeholders block the request until resolved. Keyboard shortcuts: `Cmd/Ctrl+Enter` send, `Alt+P` pretty JSON, `Alt+1..5` switch tabs.

### Request format
```
### Retrieve a database
GET https://api.example.com/v1/databases/:id
Authorization: Bearer token
X-Custom: abc

{
  "id": "123"
}

### Another call
POST https://api.example.com/v1/things
Content-Type: application/json

{ "name": "demo" }

# Variables and response chaining
@admhttpserver_address = http://localhost:8080

### Initiate a new session
# @name session
POST {{admhttpserver_address}}/session

### Capture session id into a variable
@adm_session = {{session.response.body.SessionId}}

### Use the captured session
GET {{admhttpserver_address}}/data/BokfAarVaelj?mode=list
adm-session: {{adm_session}}

# File naming and description
# @name Charles Automatic Feskmaskin
# This collection targets the CA Fish API
```

### Notes
- Responses are executed from the extension host (Node) to avoid CORS issues.
- Bodies are sent for all non-GET/HEAD verbs. Raw text is preserved; JSON formatting in the panel is for display only.
