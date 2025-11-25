import * as vscode from 'vscode';
import { parseHttpText } from './httpEngine';

type FileVars = { key: string; value: string };

export async function openFileConfigPanel(context: vscode.ExtensionContext, provider: any, uri: vscode.Uri) {
  const panel = vscode.window.createWebviewPanel(
    'httpFileConfig',
    `${vscode.workspace.asRelativePath(uri, false) || uri.fsPath}`,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true
    }
  );

  const initial = await loadInitial(uri);
  panel.webview.html = getFileWebview(panel.webview, initial);

  panel.webview.onDidReceiveMessage(async message => {
    if (message.type === 'saveVars') {
      await saveFileConfig(uri, message.vars as FileVars[], message.fileName, message.fileDescription);
      await provider.refresh();
    }
    if (message.type === 'addRequest') {
      await appendRequest(uri, message.request);
      await provider.refresh();
    }
  });
}

async function loadInitial(uri: vscode.Uri) {
  const buffer = await vscode.workspace.fs.readFile(uri);
  const content = buffer.toString();
  const parsed = parseHttpText(content, uri.fsPath);
  const vars: FileVars[] = [];
  parsed.actions.forEach(action => {
    if (action.type === 'setvar') {
      vars.push({ key: action.key, value: action.value });
    }
  });
  return { vars, fileName: parsed.fileName, fileDescription: parsed.fileDescription };
}

async function saveFileConfig(uri: vscode.Uri, vars: FileVars[], fileName?: string, description?: string) {
  const buffer = await vscode.workspace.fs.readFile(uri);
  const lines = buffer.toString().split(/\r?\n/);
  const parsed = parseHttpText(buffer.toString(), uri.fsPath);
  const firstRequestStart = parsed.requests.length ? Math.min(...parsed.requests.map(r => r.startLine || 0)) : lines.length;
  const rest = lines.slice(firstRequestStart).join('\n').trimStart();

  const preamble: string[] = [];
  if (fileName) {
    preamble.push(`# @name ${fileName}`);
  }
  if (description) {
    description.split('\n').forEach(line => preamble.push(`# ${line}`));
  }

  const varLines = vars.filter(v => v.key.trim() !== '').map(v => `@${v.key.trim()} = ${v.value}`);
  
  const parts = [];
  if (preamble.length > 0) parts.push(preamble.join('\n'));
  if (varLines.length > 0) parts.push(varLines.join('\n'));
  if (rest) parts.push('', rest);
  
  const newContent = parts.join('\n');
  await vscode.workspace.fs.writeFile(uri, Buffer.from(newContent));
}

async function appendRequest(uri: vscode.Uri, request: any) {
  const buffer = await vscode.workspace.fs.readFile(uri);
  const content = buffer.toString();
  const headers = Object.entries(request.headers || {})
    .filter(([k]) => k.trim() !== '')
    .map(([k, v]) => `${k}: ${v}`);
  const block = [
    '',
    `### ${request.name || request.url}`,
    `${request.method || 'GET'} ${request.url || ''}`,
    ...headers,
    '',
    request.body || ''
  ].join('\n');
  const newContent = content.trimEnd() + block + '\n';
  await vscode.workspace.fs.writeFile(uri, Buffer.from(newContent));
}

function getFileWebview(webview: vscode.Webview, initial: { vars: FileVars[]; fileName?: string; fileDescription?: string }) {
  const nonce = generateNonce();
  const payload = JSON.stringify(initial).replace(/</g, '\\u003c');
  return /* html */ `
  <!DOCTYPE html>
  <html>
    <head>
      <meta charset="UTF-8" />
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
      <style nonce="${nonce}">
        body { font-family: var(--vscode-font-family, sans-serif); color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); margin: 0; padding: 16px; }
        h2 { margin: 0 0 8px; font-size: 16px; }
        .section { margin-bottom: 18px; padding: 12px; border: 1px solid var(--vscode-panel-border); border-radius: 10px; background: var(--vscode-sideBar-background); }
        .row { display: grid; grid-template-columns: 1fr 1fr 40px; gap: 6px; align-items: center; margin-bottom: 6px; }
        input, textarea, select { width: 100%; padding: 8px; border-radius: 8px; border: 1px solid var(--vscode-input-border); background: var(--vscode-input-background); color: inherit; box-sizing: border-box; }
        button { padding: 8px 12px; border-radius: 8px; border: 1px solid var(--vscode-button-border, transparent); cursor: pointer; }
        .primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
        .ghost { background: var(--vscode-sideBar-background); color: inherit; }
        .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
        label { display: block; margin-bottom: 4px; font-size: 12px; color: var(--vscode-descriptionForeground); }
        .mb8 { margin-bottom: 8px; }
      </style>
    </head>
    <body>
      <div class="section">
        <h2>File Config</h2>
        <div class="mb8">
          <label>Name / Alias</label>
          <input id="fileName" placeholder="Display name" />
        </div>
        <div>
          <label>Description</label>
          <textarea id="fileDescription" rows="2" placeholder="File description"></textarea>
        </div>
      </div>
      <div class="section">
        <h2>File Variables</h2>
        <div id="vars"></div>
        <button class="ghost" id="addVar">Add variable</button>
      </div>
      <div class="mb8">
        <button class="primary" id="saveVars">Save Changes</button>
      </div>
      <div class="section">
        <h2>Add Request</h2>
        <div class="grid2">
          <div>
            <label>Name</label>
            <input id="reqName" placeholder="New request" />
          </div>
          <div>
            <label>Method</label>
            <select id="reqMethod">${['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].map(m => `<option value="${m}">${m}</option>`).join('')}</select>
          </div>
        </div>
        <div>
          <label>URL</label>
          <input id="reqUrl" placeholder="https://api.example.com/path" />
        </div>
        <div>
          <label>Headers (key:value per line)</label>
          <textarea id="reqHeaders" rows="3" placeholder="Content-Type: application/json"></textarea>
        </div>
        <div>
          <label>Body</label>
          <textarea id="reqBody" rows="4" placeholder='{"id":123}'></textarea>
        </div>
        <button class="primary" id="addReqBtn">Append request</button>
      </div>

      <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        const initial = ${payload};
        const varsContainer = document.getElementById('vars');
        const fileNameInput = document.getElementById('fileName');
        const fileDescInput = document.getElementById('fileDescription');
        const addVarBtn = document.getElementById('addVar');
        const saveVarsBtn = document.getElementById('saveVars');
        const reqName = document.getElementById('reqName');
        const reqMethod = document.getElementById('reqMethod');
        const reqUrl = document.getElementById('reqUrl');
        const reqHeaders = document.getElementById('reqHeaders');
        const reqBody = document.getElementById('reqBody');
        const addReqBtn = document.getElementById('addReqBtn');

        function renderVarRow(key = '', value = '') {
          const row = document.createElement('div');
          row.className = 'row';
          row.innerHTML = \`
            <input placeholder="key" value="\${key}" />
            <input placeholder="value" value="\${value}" />
            <button class="ghost">✕</button>
          \`;
          row.querySelector('button').addEventListener('click', () => row.remove());
          varsContainer.appendChild(row);
        }

        function hydrateVars() {
          varsContainer.innerHTML = '';
          (initial.vars || []).forEach(v => renderVarRow(v.key, v.value));
          if (varsContainer.children.length === 0) renderVarRow();
          fileNameInput.value = initial.fileName || '';
          fileDescInput.value = initial.fileDescription || '';
        }

        function collectVars() {
          const vars = [];
          varsContainer.querySelectorAll('.row').forEach(row => {
            const [k, v] = row.querySelectorAll('input');
            const key = k.value.trim();
            if (key) vars.push({ key, value: v.value });
          });
          return vars;
        }

        addVarBtn.addEventListener('click', () => renderVarRow());
        saveVarsBtn.addEventListener('click', () => {
          vscode.postMessage({ 
            type: 'saveVars', 
            vars: collectVars(),
            fileName: fileNameInput.value.trim(),
            fileDescription: fileDescInput.value.trim()
          });
        });

        addReqBtn.addEventListener('click', () => {
          const headers = {};
          (reqHeaders.value || '').split(/\\n/).forEach(line => {
            const m = line.match(/([^:]+):\\s*(.+)/);
            if (m) headers[m[1].trim()] = m[2].trim();
          });
          vscode.postMessage({
            type: 'addRequest',
            request: {
              name: reqName.value.trim(),
              method: reqMethod.value,
              url: reqUrl.value.trim(),
              headers,
              body: reqBody.value
            }
          });
        });

        hydrateVars();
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
