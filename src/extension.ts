import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import fetch from 'node-fetch';
import { ParsedFile, PlainRequest, sendRequestWithState, parseHttpText, clearRuntimeState } from './httpEngine';
import { openFileConfigPanel } from './filePanel';

type HttpRequest = PlainRequest & { file: vscode.Uri };

type FolderNode = {
  type: 'folder';
  key: string;
  label: string;
  uri?: vscode.Uri;
  children: TreeNode[];
};

type FileNode = {
  type: 'file';
  uri: vscode.Uri;
  label: string;
  description?: string;
  children: RequestNode[];
};

type RequestNode = {
  type: 'request';
  request: HttpRequest;
};

type TreeNode = FolderNode | FileNode | RequestNode;
type MethodIconCache = Map<string, vscode.Uri>;

class HttpDragAndDropController implements vscode.TreeDragAndDropController<TreeNode> {
  dragMimeTypes = ['application/vnd.httpbloke-request'];
  dropMimeTypes = ['application/vnd.httpbloke-request'];

  constructor(private provider: HttpTreeDataProvider) {}

  handleDrag(source: readonly TreeNode[], dataTransfer: vscode.DataTransfer) {
    const node = source.find(s => (s as RequestNode).type === 'request') as RequestNode | undefined;
    if (!node || node.type !== 'request') {
      return;
    }
    const payload = {
      id: node.request.id,
      file: node.request.file.fsPath
    };
    dataTransfer.set('application/vnd.httpbloke-request', new vscode.DataTransferItem(JSON.stringify(payload)));
  }

  async handleDrop(target: TreeNode | undefined, dataTransfer: vscode.DataTransfer) {
    const item = dataTransfer.get('application/vnd.httpbloke-request');
    if (!item) {
      return;
    }
    let parsed: { id: string; file: string };
    try {
      parsed = JSON.parse(item.value.toString());
    } catch {
      return;
    }
    const targetNode = target;
    if (!targetNode || (targetNode.type !== 'request' && targetNode.type !== 'file')) {
      return;
    }

    const targetFile = targetNode.type === 'request' ? targetNode.request.file.fsPath : targetNode.uri.fsPath;
    if (parsed.file !== targetFile) {
      return;
    }
    if (!this.provider.isNaturalSort()) {
      vscode.window.showInformationMessage('Reordering is only available in natural order.');
      return;
    }

    const targetId = targetNode.type === 'request' ? targetNode.request.id : undefined;
    const position = 'before';
    await this.provider.reorderRequestsInFile(vscode.Uri.file(parsed.file), parsed.id, targetId, position);
  }
}

export function activate(context: vscode.ExtensionContext) {
  const provider = new HttpTreeDataProvider(context);
  const dnd = new HttpDragAndDropController(provider);
  const treeView = vscode.window.createTreeView('httpExplorer', {
    treeDataProvider: provider,
    showCollapseAll: true,
    dragAndDropController: dnd
  });

  context.subscriptions.push(
    treeView,
    vscode.commands.registerCommand('httpbloke.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('httpbloke.openRequest', (arg: unknown) => {
      const request = toHttpRequest(arg);
      if (request) {
        openRequestPanel(context, provider, request);
      }
    }),
    vscode.commands.registerCommand('httpbloke.openSource', (arg: unknown) => {
      const request = toHttpRequest(arg);
      if (request) {
        openSource(request);
      }
    }),
    vscode.commands.registerCommand('httpbloke.sort.natural', () => provider.setSortOrder('natural')),
    vscode.commands.registerCommand('httpbloke.sort.alpha', () => provider.setSortOrder('alphabetical')),
    vscode.commands.registerCommand('httpbloke.pin', (arg: unknown) => {
      const request = toHttpRequest(arg);
      if (request) {
        provider.togglePin(request, true);
      }
    }),
    vscode.commands.registerCommand('httpbloke.unpin', (arg: unknown) => {
      const request = toHttpRequest(arg);
      if (request) {
        provider.togglePin(request, false);
      }
    }),
    vscode.commands.registerCommand('httpbloke.openFileConfig', (arg: unknown) => {
      const file = toFileNode(arg);
      if (file) {
        openFileConfigPanel(context, provider, file.uri);
      }
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('httpbloke.additionalRoots')) {
        provider.resetWatchers();
        provider.refresh();
      }
    }),
    { dispose: () => provider.dispose() }
  );
}

export function deactivate() {
  // nothing to clean up
}

export { openSource };

export class HttpTreeDataProvider implements vscode.TreeDataProvider<TreeNode> {
  private tree: TreeNode[] = [];
  private emitter = new vscode.EventEmitter<TreeNode | undefined | void>();
  private watchers: vscode.FileSystemWatcher[] = [];
  private methodIcons: MethodIconCache = new Map();
  private sortOrder: 'natural' | 'alphabetical';
  private perFileSort: Map<string, 'natural' | 'alphabetical'>;
  private pinned: Set<string>;
  private lastStatus: Map<string, number>;
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private context: vscode.ExtensionContext) {
    this.sortOrder = (context.globalState.get<'natural' | 'alphabetical'>('httpbloke.sortOrder') || 'natural');
    this.perFileSort = new Map(Object.entries(context.globalState.get<Record<string, string>>('httpbloke.perFileSort') || {})) as Map<
      string,
      'natural' | 'alphabetical'
    >;
    this.pinned = new Set(context.globalState.get<string[]>('httpbloke.pins') || []);
    this.lastStatus = new Map(Object.entries(context.globalState.get<Record<string, number>>('httpbloke.lastStatus') || {}));
    this.refresh();
    this.resetWatchers();
  }

  async refresh(): Promise<void> {
    this.tree = await this.buildTree();
    this.emitter.fire(undefined);
  }

  private methodIcon(method: string): vscode.Uri | vscode.ThemeIcon {
    const key = method.toUpperCase();
    if (this.methodIcons.has(key)) {
      return this.methodIcons.get(key)!;
    }
    const iconFile = path.join(this.context.extensionPath, 'resources', `method-${key}.svg`);
    if (fs.existsSync(iconFile)) {
      const uri = vscode.Uri.file(iconFile);
      this.methodIcons.set(key, uri);
      return uri;
    }
    return new vscode.ThemeIcon('symbol-key');
  }

  setSortOrder(order: 'natural' | 'alphabetical') {
    this.sortOrder = order;
    this.context.globalState.update('httpbloke.sortOrder', order);
    this.refresh();
  }

  togglePin(request: HttpRequest, value: boolean) {
    const id = request.id;
    if (value) {
      this.pinned.add(id);
    } else {
      this.pinned.delete(id);
    }
    this.context.globalState.update('httpbloke.pins', Array.from(this.pinned));
    this.refresh();
  }

  setLastStatus(request: HttpRequest, status: number) {
    this.lastStatus.set(request.id, status);
    this.context.globalState.update('httpbloke.lastStatus', Object.fromEntries(this.lastStatus));
    this.emitter.fire(undefined);
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    if (element.type === 'folder') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.Expanded);
      item.iconPath = new vscode.ThemeIcon('folder');
      return item;
    }
    if (element.type === 'file') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.Expanded);
      item.iconPath = vscode.ThemeIcon.File;
      item.resourceUri = element.uri;
      item.contextValue = 'httpFile';
      if (element.description) {
        item.tooltip = element.description;
      }
      item.command = {
        command: 'httpbloke.openFileConfig',
        title: 'Edit File Variables',
        arguments: [element]
      };
      return item;
    }

    const request = element.request;
    const label = this.pinned.has(request.id) ? `★ ${request.name || `${request.method} ${request.url}`}` : (request.name || `${request.method} ${request.url}`);
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    const last = this.lastStatus.get(request.id);
    const descParts: string[] = [];
    if (request.name) {
      descParts.push(`${request.method.toUpperCase()} ${request.url}`);
    }
    if (last !== undefined) {
      descParts.push(`· ${last}`);
    }
    if (descParts.length) {
      item.description = descParts.join(' ');
    }
    item.contextValue = this.pinned.has(request.id) ? 'httpRequestPinned' : 'httpRequest';
    item.iconPath = this.methodIcon(request.method);
    const tooltipParts = [
      `**${request.method}** ${request.url}`,
      request.description ? `\n\n${request.description}` : ''
    ];
    if (last !== undefined) {
      tooltipParts.push(`\n\nLast status: ${last}`);
    }
    item.tooltip = new vscode.MarkdownString(tooltipParts.join(''));
    item.command = {
      command: 'httpbloke.openRequest',
      title: 'Open Request',
      arguments: [request]
    };
    return item;
  }
  isNaturalSort(): boolean {
    return this.sortOrder === 'natural';
  }

  getChildren(element?: TreeNode): vscode.ProviderResult<TreeNode[]> {
    if (!element) {
      return this.tree;
    }

    if (element.type === 'folder') {
      return element.children;
    }
    if (element.type === 'file') {
      return element.children;
    }

    return [];
  }

  private async buildTree(): Promise<TreeNode[]> {
    const files = await this.collectHttpFiles();
    const roots = this.getScanRoots();
    const folders: Map<string, FolderNode> = new Map();
    const filesMap: Map<string, FileNode> = new Map();

    const ensureFolder = (parts: string[], fileUri: vscode.Uri): FolderNode => {
      const key = parts.join('/');
      if (folders.has(key)) {
        return folders.get(key)!;
      }

      const label = parts.length === 0 ? this.getWorkspaceLabel(fileUri) : parts[parts.length - 1];
      const folder: FolderNode = {
        type: 'folder',
        key,
        label,
        uri: parts.length === 0 ? fileUri : undefined,
        children: []
      };
      folders.set(key, folder);

      if (parts.length > 0) {
        const parent = ensureFolder(parts.slice(0, -1), fileUri);
        parent.children.push(folder);
      }

      return folder;
    };
    const ensureFile = (parent: FolderNode, fileUri: vscode.Uri, label?: string, description?: string): FileNode => {
      const key = fileUri.fsPath;
      if (filesMap.has(key)) {
        return filesMap.get(key)!;
      }
      const node: FileNode = {
        type: 'file',
        uri: fileUri,
        label: label || path.basename(fileUri.fsPath),
        description,
        children: []
      };
      filesMap.set(key, node);
      parent.children.push(node);
      return node;
    };

    for (const file of files) {
      const workspaceFolder = vscode.workspace.getWorkspaceFolder(file);
      const rootMatch = roots.find(root => file.fsPath === root.fsPath || file.fsPath.startsWith(root.fsPath + path.sep));
      const base = rootMatch?.fsPath ?? workspaceFolder?.uri.fsPath ?? path.dirname(file.fsPath);
      const relativeDir = path.dirname(path.relative(base, file.fsPath));
      const directories = relativeDir === '.' ? [] : relativeDir.split(path.sep).filter(Boolean);
      const rootLabel = rootMatch ? this.labelForRoot(rootMatch) : this.getWorkspaceLabel(file);
      const folderParts = [rootLabel, ...directories];
      const folderNode = ensureFolder(folderParts, file);
      const parsed = await parseHttpFile(file);
      const fileNode = ensureFile(folderNode, file, parsed.fileName, parsed.fileDescription);
      parsed.requests.forEach((req, index) => {
        const node: RequestNode = {
          type: 'request',
          request: {
            ...req,
            id: `${file.fsPath}#${index}`
          }
        };
        fileNode.children.push(node);
      });
      const order = this.perFileSort.get(file.fsPath) || this.sortOrder;
      reorderRequests(fileNode, order, this.pinned);
    }

    const rootNodes = Array.from(folders.values()).filter(f => f.key.split('/').filter(Boolean).length === 0);
    const sortNodes = (nodes: TreeNode[], parentType?: TreeNode['type']) => {
      if (!(parentType === 'file' && this.sortOrder === 'natural')) {
        nodes.sort((a, b) => {
          const weight = (node: TreeNode) => (node.type === 'folder' ? 0 : node.type === 'file' ? 1 : 2);
          const diff = weight(a) - weight(b);
          if (diff !== 0) {
            return diff;
          }
          const aLabel = nodeLabel(a);
          const bLabel = nodeLabel(b);
          return aLabel.localeCompare(bLabel);
        });
      }
      nodes.forEach(n => {
        if (n.type === 'folder') {
          sortNodes(n.children, 'folder');
        }
        if (n.type === 'file') {
          const order = this.sortOrder;
          reorderRequests(n, order, this.pinned);
        }
      });
    };

    sortNodes(rootNodes);
    return rootNodes;
  }

  private getWorkspaceLabel(uri: vscode.Uri): string {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder) {
      return folder.name;
    }
    return path.basename(path.dirname(uri.fsPath));
  }

  private labelForRoot(uri: vscode.Uri): string {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (workspaceFolder) {
      return workspaceFolder.name;
    }
    return path.basename(uri.fsPath);
  }

  private async collectHttpFiles(): Promise<vscode.Uri[]> {
    const seen = new Set<string>();
    const files: vscode.Uri[] = [];

    const workspaceFiles = await vscode.workspace.findFiles('**/*.http');
    workspaceFiles.forEach(uri => {
      if (!seen.has(uri.fsPath)) {
        seen.add(uri.fsPath);
        files.push(uri);
      }
    });

    const extraRoots = this.getScanRoots().filter(root => !isWithinWorkspace(root.fsPath));
    for (const root of extraRoots) {
      const extraFiles = await walkForHttp(root.fsPath);
      extraFiles.forEach(filePath => {
        if (!seen.has(filePath)) {
          seen.add(filePath);
          files.push(vscode.Uri.file(filePath));
        }
      });
    }

    return files;
  }

  private getScanRoots(): vscode.Uri[] {
    const roots: vscode.Uri[] = [];
    const workspaceRoots = vscode.workspace.workspaceFolders?.map(f => f.uri) ?? [];
    roots.push(...workspaceRoots);

    const configured = vscode.workspace.getConfiguration('httpbloke').get<string[]>('additionalRoots') ?? [];
    const base = workspaceRoots[0]?.fsPath;
    configured.forEach(entry => {
      const root = resolveRoot(entry, base);
      if (root) {
        roots.push(root);
      }
    });

    const deduped = new Map<string, vscode.Uri>();
    roots.forEach(r => deduped.set(r.fsPath, r));
    return Array.from(deduped.values());
  }

  resetWatchers() {
    this.watchers.forEach(w => w.dispose());
    this.watchers = [];
    const roots = this.getScanRoots();
    roots.forEach(root => {
      const pattern = new vscode.RelativePattern(root, '**/*.http');
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      watcher.onDidChange(uri => {
        clearRuntimeState(uri.fsPath);
        this.refresh();
      });
      watcher.onDidCreate(uri => {
        clearRuntimeState(uri.fsPath);
        this.refresh();
      });
      watcher.onDidDelete(uri => {
        clearRuntimeState(uri.fsPath);
        this.refresh();
      });
      this.watchers.push(watcher);
    });
  }

  dispose() {
    this.watchers.forEach(w => w.dispose());
    this.emitter.dispose();
  }

  async reorderRequestsInFile(file: vscode.Uri, fromId: string, targetId: string | undefined, position: 'before' | 'after' | string) {
    const buffer = await vscode.workspace.fs.readFile(file);
    const text = buffer.toString();
    const lines = text.split(/\r?\n/);
    const parsed = parseHttpText(text, file.fsPath);
    if (parsed.requests.length === 0) return;
    const requests = parsed.requests;
    const blocks: { id: string; text: string }[] = [];
    const starts = requests
      .map(r => r.startLine ?? 0)
      .sort((a, b) => a - b);
    const preambleEnd = starts[0];
    const preamble = lines.slice(0, preambleEnd).join('\n');

    for (let i = 0; i < requests.length; i++) {
      const startLine = requests[i].startLine ?? 0;
      const endLine = i < requests.length - 1 ? requests[i + 1].startLine ?? lines.length : lines.length;
      const blockText = lines.slice(startLine, endLine).join('\n');
      blocks.push({ id: requests[i].id, text: blockText });
    }

    const fromIdx = blocks.findIndex(b => b.id === fromId);
    const toIdx = targetId ? blocks.findIndex(b => b.id === targetId) : blocks.length - 1;
    if (fromIdx === -1 || toIdx === -1) {
      return;
    }
    const [moved] = blocks.splice(fromIdx, 1);
    const normalizedPos = position === 'after' ? 'after' : 'before';
    let insertPos = normalizedPos === 'after' ? toIdx : toIdx;
    if (normalizedPos === 'after' && fromIdx < toIdx) {
      insertPos = toIdx;
    } else if (normalizedPos === 'after' && fromIdx > toIdx) {
      insertPos = toIdx + 1;
    } else if (normalizedPos === 'before' && fromIdx < toIdx) {
      insertPos = toIdx - 1;
    }
    blocks.splice(Math.min(insertPos, blocks.length), 0, moved);

    const newContent = [preamble, ...blocks.map(b => b.text)].filter(Boolean).join('\n');
    await vscode.workspace.fs.writeFile(file, Buffer.from(newContent));
    clearRuntimeState(file.fsPath);
    await this.refresh();
  }
}

async function openRequestPanel(context: vscode.ExtensionContext, provider: HttpTreeDataProvider, request: HttpRequest) {
  const panel = vscode.window.createWebviewPanel(
    'httpRequest',
    request.name,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true
    }
  );

  const initial = {
    name: request.name,
    method: request.method,
    url: request.url,
    headers: request.headers,
    body: request.body,
    startLine: request.startLine,
    description: request.description,
    file: request.file.toString()
  };

  panel.webview.html = getWebviewContent(initial, panel.webview);

  panel.webview.onDidReceiveMessage(async message => {
    if (message.type === 'send') {
      const req: HttpRequest = {
        ...request,
        ...message.payload,
        overrides: message.overrides || {},
        file: request.file,
        alias: request.alias,
        id: request.id,
        fileKey: request.file.fsPath
      };
      try {
        console.log('[httpbloke] host got send', req.method, req.url);
        panel.webview.postMessage({ type: 'ack' });
        const fileText = (await vscode.workspace.fs.readFile(request.file)).toString();
        const result = await sendRequestWithState(req, fileText, fetch as any);
        panel.webview.postMessage({
          type: 'response',
          payload: result.response,
          missing: result.missing,
          resolved: result.resolved
        });
        if (result.response) {
          provider.setLastStatus(request, result.response.status);
        }
      } catch (err: any) {
        panel.webview.postMessage({ type: 'error', payload: err?.message ?? String(err) });
      }
    }
    if (message.type === 'openSource') {
      const latest = await findRequestInFile(request);
      await openSource(latest || request);
    }
  });
}

async function openSource(request: HttpRequest) {
  let startLine = request.startLine;
  if (startLine === undefined) {
    try {
      const content = (await vscode.workspace.fs.readFile(request.file)).toString();
      const parsed = parseHttpText(content, request.file.fsPath);
      const match = parsed.requests.find(r => r.id === request.id || r.alias === request.alias || r.name === request.name);
      if (match?.startLine !== undefined) {
        startLine = match.startLine;
      }
    } catch {
      // ignore, fallback to 0
    }
  }

  const doc = await vscode.workspace.openTextDocument(request.file);
  const editor = await vscode.window.showTextDocument(doc, { preview: false });
  const line = Math.max(0, startLine ?? 0);
  const range = new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER);
  editor.selection = new vscode.Selection(range.start, range.end);
  editor.revealRange(range, vscode.TextEditorRevealType.AtTop);
}

async function findRequestInFile(request: HttpRequest): Promise<HttpRequest | undefined> {
  try {
    const content = (await vscode.workspace.fs.readFile(request.file)).toString();
    const parsed = parseHttpText(content, request.file.fsPath);
    const found = parsed.requests.find(r => r.id === request.id || r.alias === request.alias || r.name === request.name);
    if (found) {
      return { ...found, file: request.file };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function toHttpRequest(arg: any): HttpRequest | undefined {
  if (!arg) {
    return undefined;
  }
  if ((arg as RequestNode).request) {
    return (arg as RequestNode).request;
  }
  if ((arg as HttpRequest).url) {
    return arg as HttpRequest;
  }
  return undefined;
}

async function parseHttpFile(
  uri: vscode.Uri
): Promise<{ requests: HttpRequest[]; actions: ParsedFile['actions']; fileName?: string; fileDescription?: string }> {
  const buffer = await vscode.workspace.fs.readFile(uri);
  const content = buffer.toString();
  const parsed = parseHttpText(content, uri.fsPath);
  const requests: HttpRequest[] = parsed.requests.map(req => ({ ...req, file: uri }));
  return { actions: parsed.actions, requests, fileName: parsed.fileName, fileDescription: parsed.fileDescription };
}

async function walkForHttp(root: string): Promise<string[]> {
  const results: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.http')) {
        results.push(full);
      }
    }
  }
  return results;
}

function resolveRoot(input: string, workspaceBase?: string): vscode.Uri | undefined {
  if (!input) {
    return undefined;
  }
  const expanded = input.replace(/^~(?=$|\/)/, os.homedir());
  const absolute = path.isAbsolute(expanded);
  const target = absolute ? expanded : workspaceBase ? path.join(workspaceBase, expanded) : undefined;
  if (!target) {
    return undefined;
  }
  return vscode.Uri.file(target);
}

function isWithinWorkspace(filePath: string): boolean {
  return (vscode.workspace.workspaceFolders ?? []).some(folder => {
    const folderPath = folder.uri.fsPath;
    return filePath === folderPath || filePath.startsWith(folderPath + path.sep);
  });
}

function getWebviewContent(initial: any, webview: vscode.Webview): string {
  const nonce = generateNonce();
  const initialPayload = JSON.stringify(initial).replace(/</g, '\\u003c');
  return /* html */ `
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>HTTP Bloke</title>
        <style nonce="${nonce}">
          :root {
            color-scheme: light dark;
            --bg: var(--vscode-editor-background, #0f172a);
            --panel: var(--vscode-sideBar-background, #111827);
            --text: var(--vscode-editor-foreground, #e5e7eb);
            --muted: var(--vscode-descriptionForeground, #94a3b8);
            --accent: var(--vscode-button-background, #22c55e);
            --accent-fg: var(--vscode-button-foreground, #0b111c);
            --danger: var(--vscode-errorForeground, #ef4444);
            --border: var(--vscode-panel-border, rgba(255,255,255,0.08));
            --input-bg: var(--vscode-input-background, rgba(255,255,255,0.04));
            --input-border: var(--vscode-input-border, var(--border));
            --pill-bg: var(--vscode-badge-background, rgba(255,255,255,0.06));
            --pill-fg: var(--vscode-badge-foreground, var(--text));
            --shadow: 0 12px 40px rgba(0,0,0,0.22);
          }
          * { box-sizing: border-box; }
          body {
            margin: 0;
            font-family: "Work Sans", "SF Pro Display", "Fira Sans", system-ui, sans-serif;
            color: var(--text);
            background: var(--bg);
          }
          .shell { padding: 18px 18px 26px; display: grid; grid-template-columns: 360px 1fr; gap: 18px; min-height: 100vh; }
          .card {
            background: var(--panel);
            border: 1px solid var(--border);
            border-radius: 18px;
            box-shadow: var(--shadow);
            backdrop-filter: blur(10px);
          }
          .sidebar { padding: 14px 14px 10px; display:flex; flex-direction:column; gap:14px; }
          .main { padding: 14px; }
          .section-title {
            letter-spacing: 0.02em;
            font-weight: 700;
            font-size: 13px;
            text-transform: uppercase;
            color: #c8d0e0;
            margin: 6px 0 12px;
          }
          .method-chip { display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px; border-radius: 12px; background: var(--pill-bg); border: 1px solid var(--border); font-weight: 650; color: var(--pill-fg); }
          .method-chip select { background: transparent; border: none; color: inherit; font: inherit; }
          .url-input {
            width: 100%;
            padding: 10px 12px;
            border-radius: 12px;
            border: 1px solid var(--input-border);
            background: var(--input-bg);
            color: var(--text);
          }
          label {
            font-size: 12px;
            color: var(--muted);
            margin-bottom: 6px;
            display: block;
          }
          .header-row, .adder {
            display: grid;
            grid-template-columns: 1fr 1fr 42px;
            gap: 6px;
            align-items: center;
            margin-bottom: 6px;
          }
          .triple-row { display:grid; grid-template-columns: 1fr 1fr 1fr 42px; gap:6px; align-items:center; margin-bottom:6px; }
          .input {
            background: var(--input-bg);
            border: 1px solid var(--input-border);
            color: var(--text);
            border-radius: 10px;
            padding: 8px 10px;
          }
          textarea.input {
            min-height: 120px;
            resize: vertical;
            font-family: "JetBrains Mono", "Menlo", "SFMono-Regular", monospace;
          }
          button {
            border: none;
            cursor: pointer;
            font-weight: 700;
          }
          .btn {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            padding: 10px 16px;
            border-radius: 12px;
            color: var(--accent-fg);
            background: var(--accent);
            box-shadow: 0 8px 20px rgba(0,0,0,0.18);
          }
          .btn.secondary {
            background: var(--pill-bg);
            color: var(--text);
            box-shadow: none;
          }
          .pill {
            display: inline-flex;
            align-items: center;
            padding: 6px 12px;
            border-radius: 999px;
            border: 1px solid var(--border);
            color: var(--pill-fg);
            gap: 8px;
            background: var(--pill-bg);
          }
          .response-card {
            margin-top: 14px;
            padding: 12px;
            border-radius: 14px;
            border: 1px solid var(--border);
            background: rgba(255,255,255,0.02);
          }
          .response-body {
            margin-top: 10px;
            background: rgba(0,0,0,0.5);
            border-radius: 12px;
            padding: 12px;
            font-family: "JetBrains Mono", "Menlo", "SFMono-Regular", monospace;
            white-space: pre-wrap;
            word-break: break-word;
          }
          .header-list {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 6px 10px;
            margin-top: 8px;
          }
          .glow-bar {
            height: 5px;
            background: linear-gradient(90deg, #22c55e, #3b82f6, #a855f7);
            border-radius: 12px;
            margin-bottom: 14px;
            opacity: 0.6;
          }
          .row {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 12px;
          }
          .mini {
            font-size: 11px;
            color: var(--muted);
          }
          .tabs { display:flex; gap:8px; margin-bottom:12px; }
          .tab { padding:8px 12px; border-radius:10px; border:1px solid var(--border); background:rgba(255,255,255,0.03); color:#e5e7eb; cursor:pointer; }
          .tab.active { background:rgba(34,197,94,0.12); border-color:rgba(34,197,94,0.4); color:#86efac; }
          .stack { display:flex; flex-direction:column; gap:10px; }
          .chip { display:inline-flex; align-items:center; gap:6px; padding:6px 10px; border-radius:10px; border:1px solid var(--border); color:var(--muted); }
          .pill-btn { background:var(--pill-bg); border:1px solid var(--border); color:var(--text); padding:8px 12px; border-radius:10px; cursor:pointer; }
          .align-start { align-items: flex-start; }
          .mb8 { margin-bottom:8px; }
          .mt6 { margin-top:6px; }
          .mt8 { margin-top:8px; }
          .mt10 { margin-top:10px; }
          .desc { white-space: pre-line; color: var(--muted); }
          .status-ok { color: var(--accent); }
          .status-bad { color: var(--danger); }
          .danger-text { color: var(--danger); }
          .hidden { display: none; }
          .justify-between { justify-content: space-between; }
        </style>
      </head>
      <body>
        <div class="shell">
          <div class="sidebar card">
            <div class="section-title">Request</div>
            <div class="stack">
              <div>
                <label for="name">Name</label>
                <input class="url-input" id="name" placeholder="Request name" />
              </div>
              <div id="descriptionText" class="mini desc"></div>
              <div class="method-chip">
                <span>Method</span>
                <select id="method">
                  ${['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].map(m => `<option value="${m}">${m}</option>`).join('')}
                </select>
              </div>
              <div>
                <label for="url">URL</label>
                <input class="url-input" id="url" placeholder="https://api.example.com/path" />
                <div class="mini mt6">Params tab lets you edit query string key/values.</div>
              </div>
              <div class="row align-start">
                <button class="btn" id="sendBtn" type="button">Send</button>
                <button class="btn secondary" id="openSource" type="button">Open source</button>
              </div>
              <div class="chip">Start line: <span id="metaLine">—</span></div>
            </div>
          </div>
          <div class="main card">
            <div class="glow-bar"></div>
            <div class="tabs">
              <div class="tab active" data-tab="params">Params</div>
              <div class="tab" data-tab="headers">Headers</div>
              <div class="tab" data-tab="body">Body</div>
              <div class="tab" data-tab="response">Response</div>
              <div class="tab" data-tab="vars">Vars</div>
            </div>
            <div id="params" class="tab-panel">
              <div class="row mb8">
                <span class="mini">Query parameters attached to the URL. Blank keys are ignored.</span>
                <button class="pill-btn" id="addParam" type="button">Add param</button>
              </div>
              <div id="paramsContainer"></div>
            </div>
            <div id="headers" class="tab-panel hidden">
              <div class="row mb8">
                <span class="mini">Headers applied to this request.</span>
                <button class="pill-btn" id="addHeader" type="button">Add header</button>
              </div>
              <div id="headersContainer"></div>
            </div>
            <div id="body" class="tab-panel hidden">
              <div class="row mb8">
                <span class="mini">Raw body; sent as-is unless method is GET/HEAD.</span>
                <button class="pill-btn" id="prettyJson" type="button">Pretty JSON</button>
              </div>
              <textarea class="input" id="bodyInput" placeholder="{\"id\":123}"></textarea>
            </div>
            <div id="response" class="tab-panel hidden">
              <div id="responseCard" class="response-card mini">No request sent yet.</div>
            </div>
            <div id="vars" class="tab-panel hidden">
              <div class="row mb8">
                <span class="mini">Resolved variables; overrides apply only to this request.</span>
                <button class="pill-btn" id="addOverride" type="button">Add override</button>
              </div>
              <div id="varsView" class="response-card mini">No variables resolved yet.</div>
              <div class="row mt10">
                <span class="mini">Overrides</span>
              </div>
              <div id="overridesContainer"></div>
            </div>
          </div>
        </div>
        <script nonce="${nonce}">
          (function() {
          var vscode = acquireVsCodeApi();
          var initial = ${initialPayload};

          var urlInput = document.getElementById('url');
          var nameInput = document.getElementById('name');
          var bodyInput = document.getElementById('bodyInput');
          var methodSelect = document.getElementById('method');
          var responseCard = document.getElementById('responseCard');
          var sendBtn = document.getElementById('sendBtn');
          var addHeaderBtn = document.getElementById('addHeader');
          var addParamBtn = document.getElementById('addParam');
          var openSourceBtn = document.getElementById('openSource');
          var paramsContainer = document.getElementById('paramsContainer');
          var headersContainer = document.getElementById('headersContainer');
          var prettyBtn = document.getElementById('prettyJson');
          var metaLine = document.getElementById('metaLine');
          var descriptionText = document.getElementById('descriptionText');
          var varsView = document.getElementById('varsView');
          var overridesContainer = document.getElementById('overridesContainer');
          var addOverrideBtn = document.getElementById('addOverride');

          try { console.log('[httpbloke] webview init'); } catch {}
          if (!urlInput || !nameInput || !bodyInput || !methodSelect || !responseCard || !sendBtn || !addHeaderBtn || !addParamBtn || !openSourceBtn || !paramsContainer || !headersContainer || !prettyBtn || !metaLine || !descriptionText || !varsView || !overridesContainer || !addOverrideBtn) {
            console.error('HTTP Bloke: webview could not find required nodes');
            if (responseCard) responseCard.textContent = 'Unable to load view.';
            return;
          }
          function renderRow(container, key = '', value = '', className = 'header-row', keyPlaceholder = 'Key', valuePlaceholder = 'Value') {
            const row = document.createElement('div');
            row.className = className;
            row.innerHTML = \`
              <input class="input" placeholder="\${keyPlaceholder}" value="\${key}" />
              <input class="input" placeholder="\${valuePlaceholder}" value="\${value}" />
              <button class="btn secondary" title="Remove">✕</button>
            \`;
            row.querySelector('button').addEventListener('click', () => row.remove());
            container.appendChild(row);
          }

          function hydrate() {
            nameInput.value = initial.name || '';
            methodSelect.value = initial.method || 'GET';
            urlInput.value = initial.url || '';
            bodyInput.value = initial.body || '';
            descriptionText.textContent = initial.description || '';
            headersContainer.innerHTML = '';
            paramsContainer.innerHTML = '';
            overridesContainer.innerHTML = '';
            Object.entries(initial.headers || {}).forEach(([k,v]) => renderRow(headersContainer, k, v, 'header-row', 'Header', 'Value'));
            const parsedQuery = parseQueryParams(initial.url || '');
            Object.entries(parsedQuery).forEach(([k,v]) => renderRow(paramsContainer, k, v, 'header-row', 'Key', 'Value'));
            if (headersContainer.children.length === 0) renderRow(headersContainer, '', '', 'header-row', 'Header', 'Value');
            if (paramsContainer.children.length === 0) renderRow(paramsContainer, '', '', 'header-row', 'Key', 'Value');
            if (overridesContainer.children.length === 0) renderRow(overridesContainer, '', '', 'header-row', 'Key', 'Value');
            metaLine.textContent = Number.isInteger(initial.startLine) ? initial.startLine + 1 : '—';
          }

          function collectKeyValues(container) {
            const result = {};
            container.querySelectorAll('.header-row').forEach(row => {
              const [keyInput, valueInput] = row.querySelectorAll('input');
              const key = keyInput.value.trim();
              const value = valueInput.value.trim();
              if (key) {
                result[key] = value;
              }
            });
            return result;
          }

          function formatJsonIfPossible(text) {
            try {
              return JSON.stringify(JSON.parse(text), null, 2);
            } catch {
              return text;
            }
          }

          function renderResponse(res, missing = []) {
            if (!res) {
              responseCard.textContent = missing.length ? 'Missing required placeholders: ' + missing.join(', ') : 'Missing data';
              return;
            }
            const statusClass = res.ok ? 'status-ok' : 'status-bad';
            const headers = Object.entries(res.headers || {})
              .map(([k,v]) => \`<div><strong>\${k}</strong></div><div>\${v}</div>\`)
              .join('');
            const missingText = missing.length ? '<div class="mini danger-text mt6">Missing placeholders: ' + missing.join(', ') + '</div>' : '';
            responseCard.innerHTML = \`
              <div class="row">
                <div class="pill \${statusClass}">
                  <span>\${res.status} \${res.statusText || ''}</span>
                </div>
                <div class="mini">⏱ \${res.duration} ms · \${res.size} bytes</div>
              </div>
              <div class="mini mt8">\${res.url || ''}</div>
              <div class="header-list">\${headers}</div>
              <div class="response-body">\${escapeHtml(formatJsonIfPossible(res.body || ''))}</div>
              \${missingText}
            \`;
          }

          function escapeHtml(str) {
            return str
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;');
          }

          function setActiveTab(tabId) {
            const tabs = Array.from(document.querySelectorAll('.tab'));
            const panels = Array.from(document.querySelectorAll('.tab-panel'));
            tabs.forEach(t => t.classList.remove('active'));
            panels.forEach(p => p.classList.add('hidden'));
            const tabEl = tabs.find(t => t.dataset.tab === tabId);
            const panelEl = document.getElementById(tabId);
            if (tabEl) tabEl.classList.add('active');
            if (panelEl) panelEl.classList.remove('hidden');
          }

          sendBtn.addEventListener('click', () => {
            try { console.log('[httpbloke] send click'); } catch {}
            const payload = {
              name: nameInput.value.trim(),
              method: methodSelect.value,
              url: buildUrl(urlInput.value.trim(), collectKeyValues(paramsContainer)),
              headers: collectKeyValues(headersContainer),
              body: bodyInput.value
            };
            setActiveTab('response');
            responseCard.textContent = 'Sending...';
            try {
              vscode.postMessage({ type: 'send', payload, overrides: collectKeyValues(overridesContainer) });
            } catch (err) {
              console.error('HTTP Bloke postMessage failed', err);
              responseCard.textContent = 'Failed to send request: ' + err;
            }
          });

          addHeaderBtn.addEventListener('click', () => renderRow(headersContainer, '', '', 'header-row', 'Header', 'Value'));
          addParamBtn.addEventListener('click', () => renderRow(paramsContainer, '', '', 'header-row', 'Key', 'Value'));
          openSourceBtn.addEventListener('click', () => vscode.postMessage({ type: 'openSource' }));
          prettyBtn.addEventListener('click', () => {
            bodyInput.value = formatJsonIfPossible(bodyInput.value);
          });
          addOverrideBtn.addEventListener('click', () => renderRow(overridesContainer, '', '', 'header-row', 'Key', 'Value'));

          document.querySelectorAll('.tab').forEach(tab => {
            tab.addEventListener('click', () => setActiveTab(tab.dataset.tab));
          });

          window.addEventListener('message', (event) => {
            const message = event.data;
            if (message.type === 'ack') {
              responseCard.textContent = 'Processing...';
            }
            if (message.type === 'response') {
              setActiveTab('response');
              if (message.payload) {
                renderResponse(message.payload, message.missing || []);
              } else {
                renderResponse(undefined, message.missing || []);
              }
              renderVars(message.resolved || {});
            }
            if (message.type === 'error') {
              responseCard.textContent = '⚠ ' + message.payload;
            }
          });

          function parseQueryParams(rawUrl) {
            try {
              const url = new URL(rawUrl);
              const out = {};
              url.searchParams.forEach((v, k) => { out[k] = v; });
              return out;
            } catch { return {}; }
          }

          function buildUrl(rawUrl, params) {
            try {
              const url = new URL(rawUrl);
              url.search = '';
              Object.entries(params).forEach(([k,v]) => url.searchParams.append(k, v));
              return url.toString();
            } catch {
              const qs = Object.entries(params).map(([k,v]) => \`\${encodeURIComponent(k)}=\${encodeURIComponent(v)}\`).join('&');
              return qs ? rawUrl.split('?')[0] + '?' + qs : rawUrl;
            }
          }

          function renderVars(vars) {
            if (!vars || Object.keys(vars).length === 0) {
              varsView.textContent = 'No variables resolved yet.';
              return;
            }
            const entries = Object.entries(vars).map(([k,v]) => \`<div class="row justify-between"><span>\${k}</span><span class="mini">\${escapeHtml(String(v))}</span></div>\`).join('');
            varsView.innerHTML = entries;
          }

          window.addEventListener('keydown', (e) => {
            const meta = e.metaKey || e.ctrlKey;
            if (meta && e.key === 'Enter') {
              e.preventDefault();
              sendBtn.click();
            }
            if (e.altKey && (e.key === 'p' || e.key === 'P')) {
              e.preventDefault();
              prettyBtn.click();
            }
            const tabKeys = ['1','2','3','4','5'];
            if (e.altKey && tabKeys.includes(e.key)) {
              e.preventDefault();
              const index = parseInt(e.key, 10) - 1;
              const tabs = Array.from(document.querySelectorAll('.tab'));
              if (tabs[index]) {
                tabs[index].dispatchEvent(new Event('click'));
              }
            }
          });

          try {
            if (document.readyState === 'loading') {
              document.addEventListener('DOMContentLoaded', hydrate, { once: true });
            } else {
              hydrate();
            }
          } catch (err) {
            console.error('HTTP Bloke hydrate failed', err);
            responseCard.textContent = 'Unable to load request data.';
          }
          })();
        </script>
      </body>
    </html>
  `;
}

function generateNonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

function nodeLabel(node: TreeNode): string {
  if (node.type === 'folder') {
    return node.label;
  }
  if (node.type === 'file') {
    return node.label;
  }
  return node.request.name;
}

function toFileNode(arg: any): FileNode | undefined {
  if (!arg) return undefined;
  if ((arg as FileNode).type === 'file') return arg as FileNode;
  return undefined;
}

function reorderRequests(fileNode: FileNode, order: 'natural' | 'alphabetical', pinned: Set<string>) {
  const children = fileNode.children;
  const pinnedNodes = children.filter(c => pinned.has(c.request.id));
  const rest = children.filter(c => !pinned.has(c.request.id));

  const sortList = (list: RequestNode[]) =>
    list.slice().sort((a, b) => nodeLabel(a).localeCompare(nodeLabel(b)));

  const finalList =
    order === 'alphabetical'
      ? [...sortList(pinnedNodes), ...sortList(rest)]
      : [...pinnedNodes, ...rest];

  fileNode.children = finalList;
}
