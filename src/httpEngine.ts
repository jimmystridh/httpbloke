export type PlainRequest = {
  id: string;
  name: string;
  alias?: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  fileKey: string;
  startLine?: number;
  description?: string;
  overrides?: Record<string, string>;
};

export type ResponseSnapshot = {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bodyText: string;
  bodyJson?: any;
  url: string;
};

export type FileAction =
  | { type: 'setvar'; key: string; value: string; line: number }
  | { type: 'request'; request: PlainRequest };

export type ParsedFile = {
  requests: PlainRequest[];
  actions: FileAction[];
  fileName?: string;
  fileDescription?: string;
};

type FileRuntimeState = {
  vars: Record<string, string>;
  responses: Map<string, ResponseSnapshot>;
};

const runtimeState = new Map<string, FileRuntimeState>();

export type FetchLike = (input: any, init?: any) => Promise<{
  status: number;
  statusText: string;
  headers: { forEach(cb: (value: string, key: string) => void): void };
  text(): Promise<string>;
  url: string;
}>;

export function parseHttpText(text: string, fileKey: string): ParsedFile {
  const lines = text.split(/\r?\n/);
  const actions: FileAction[] = [];
  const requests: PlainRequest[] = [];
  let fileName: string | undefined;
  const fileDesc: string[] = [];

  const pushRequest = (blockLines: string[], startLine: number, nameHint?: string) => {
    const parsed = parseBlock(blockLines.join('\n').trim(), nameHint, fileKey, requests.length, startLine);
    if (parsed) {
      actions.push({ type: 'request', request: parsed });
      requests.push(parsed);
    }
  };

  let block: string[] = [];
  let blockStart = 0;
  let nameHint: string | undefined;

  const flushBlock = () => {
    if (block.length > 0) {
      pushRequest(block, blockStart, nameHint);
      block = [];
      nameHint = undefined;
    }
  };

  let startedRequests = false;
  lines.forEach((line, index) => {
    const sepMatch = line.match(/^###\s*(.*)$/);
    const setVarMatch = line.match(/^@([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!startedRequests && block.length === 0) {
      const fileNameMatch = line.match(/^\s*#\s*@name\s+(.+)$/i);
      if (fileNameMatch) {
        fileName = fileNameMatch[1].trim();
        return;
      }
      if (line.trim().startsWith('#') && !sepMatch) {
        const stripped = line.replace(/^\s*#\s*/, '');
        fileDesc.push(stripped);
        return;
      }
    }
    if (sepMatch) {
      flushBlock();
      blockStart = index + 1;
      nameHint = sepMatch[1]?.trim() || undefined;
      startedRequests = true;
      return;
    }
    if (setVarMatch) {
      flushBlock();
      actions.push({ type: 'setvar', key: setVarMatch[1], value: setVarMatch[2].trim(), line: index });
      return;
    }
    if (block.length === 0) {
      blockStart = index;
    }
    block.push(line);
  });
  flushBlock();

  if (!fileName) {
    const prefix = text.split(/^###/m)[0] || '';
    const match = prefix.match(/^\s*#\s*@name\s+(.+)$/m);
    if (match) {
      fileName = match[1].trim();
    }
  }
  let descriptionText = fileDesc.join('\n').trim() || undefined;
  if (!descriptionText) {
    const prefix = text.split(/^###/m)[0] || '';
    const matches = Array.from(prefix.matchAll(/^\s*#\s*(?!@name)(.+)$/gm)).map(m => m[1].trim());
    if (matches.length) {
      descriptionText = matches.join('\n');
    }
  }
  const finalName = fileName || (descriptionText ? descriptionText.split('\n')[0] : undefined);
  return { requests, actions, fileName: finalName, fileDescription: descriptionText };
}

function parseBlock(
  block: string,
  nameHint: string | undefined,
  fileKey: string,
  index: number,
  startLineBase: number
): PlainRequest | undefined {
  const lines = block.split(/\r?\n/);
  let cursor = 0;
  let name = nameHint || '';
  let alias: string | undefined;
  const descLines: string[] = [];

  while (cursor < lines.length && lines[cursor].trim().startsWith('#')) {
    const trimmed = lines[cursor].replace(/^#+\s*/, '').trim();
    if (trimmed.toLowerCase().startsWith('@name')) {
      const parts = trimmed.split(/\s+/);
      alias = parts[1] || '';
    } else if (!name) {
      name = trimmed;
    } else {
      descLines.push(trimmed);
    }
    cursor++;
  }

  while (cursor < lines.length && lines[cursor].trim() === '') {
    cursor++;
  }

  if (cursor >= lines.length) {
    return undefined;
  }

  const firstLine = lines[cursor];
  const match = firstLine.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$/i);
  if (!match) {
    return undefined;
  }

  const method = match[1].toUpperCase();
  const url = match[2].trim();
  const methodLineIndex = cursor;
  cursor++;

  const headers: Record<string, string> = {};
  for (; cursor < lines.length; cursor++) {
    const line = lines[cursor];
    if (line.trim() === '') {
      cursor++;
      break;
    }
    const headerMatch = line.match(/^([^:]+):\s*(.+)$/);
    if (headerMatch) {
      headers[headerMatch[1].trim()] = headerMatch[2].trim();
    }
  }

  const body = lines.slice(cursor).join('\n').trim();
  const displayName = name || alias || `${method} ${url}`;
  const request: PlainRequest = {
    name: displayName,
    alias,
    method,
    url,
    headers,
    body,
    id: `${fileKey}#${index}`,
    fileKey,
    startLine: startLineBase + methodLineIndex,
    description: descLines.join('\n').trim() || undefined
  };
  return request;
}

function getRuntimeState(fileKey: string): FileRuntimeState {
  if (!runtimeState.has(fileKey)) {
    runtimeState.set(fileKey, { vars: {}, responses: new Map() });
  }
  return runtimeState.get(fileKey)!;
}

export function clearRuntimeState(fileKey: string) {
  runtimeState.delete(fileKey);
}

function recomputeVars(actions: FileAction[], state: FileRuntimeState) {
  const vars: Record<string, string> = {};
  actions.forEach(action => {
    if (action.type === 'setvar') {
      const resolved = resolveTemplateString(action.value, vars, state.responses);
      vars[action.key] = resolved.value;
    }
  });
  state.vars = vars;
}

export function resolveTemplateString(
  template: string,
  vars: Record<string, string>,
  responses: Map<string, ResponseSnapshot>,
  missing: string[] = []
) {
  const value = template.replace(/{{\s*([^}]+)\s*}}/g, (_, expr) => {
    const key = expr.trim();
    const resolved = resolvePlaceholder(key, vars, responses);
    if (resolved === undefined) {
      missing.push(key);
      return '';
    }
    return String(resolved);
  });
  return { value, missing };
}

function resolvePlaceholder(
  expr: string,
  vars: Record<string, string>,
  responses: Map<string, ResponseSnapshot>
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(vars, expr)) {
    return vars[expr];
  }
  const parts = expr.split('.');
  const root = parts.shift()!;
  const snapshot = responses.get(root);
  if (!snapshot) {
    return undefined;
  }
  if (parts[0] === 'response') {
    parts.shift();
  }
  if (parts.length === 0) {
    return undefined;
  }
  const head = parts.shift()!;
  if (head === 'status') return String(snapshot.status);
  if (head === 'statusText') return snapshot.statusText;
  if (head === 'url') return snapshot.url;
  if (head === 'headers') {
    const headerKey = (parts.shift() || '').toLowerCase();
    return snapshot.headers[headerKey];
  }
  if (head === 'body' || head === 'json') {
    if (!snapshot.bodyJson || (head === 'body' && parts.length === 0)) {
      return head === 'body' ? snapshot.bodyText : undefined;
    }
    let current: any = snapshot.bodyJson;
    for (const part of parts) {
      if (current && Object.prototype.hasOwnProperty.call(current, part)) {
        current = current[part];
      } else {
        return undefined;
      }
    }
    if (current === undefined || current === null) {
      return undefined;
    }
    if (typeof current === 'object') {
      return JSON.stringify(current);
    }
    return String(current);
  }
  return undefined;
}

function applyTemplatesToRequest(
  request: PlainRequest,
  state: FileRuntimeState,
  actions: FileAction[],
  missing: string[],
  overrides: Record<string, string> = {}
): PlainRequest {
  recomputeVars(actions, state);
  const vars = { ...state.vars, ...overrides };
  const resolvedHeaders: Record<string, string> = {};
  Object.entries(request.headers || {}).forEach(([key, value]) => {
    const resolved = resolveTemplateString(value, vars, state.responses, missing);
    resolvedHeaders[key] = resolved.value;
  });
  const resolvedUrl = resolveTemplateString(request.url, vars, state.responses, missing).value;
  const resolvedBody = resolveTemplateString(request.body || '', vars, state.responses, missing).value;

  return {
    ...request,
    url: resolvedUrl,
    headers: resolvedHeaders,
    body: resolvedBody
  };
}

async function performRequest(request: PlainRequest, fetchImpl: FetchLike) {
  const headers: Record<string, string> = {};
  Object.entries(request.headers || {}).forEach(([key, value]) => {
    if (key.trim() !== '') {
      headers[key] = value;
    }
  });

  const start = Date.now();
  const response = await fetchImpl(request.url, {
    method: request.method || 'GET',
    headers,
    body: ['GET', 'HEAD'].includes(request.method.toUpperCase()) ? undefined : request.body
  });
  const duration = Date.now() - start;
  const text = await response.text();
  let bodyJson: any;
  try {
    bodyJson = JSON.parse(text);
  } catch {
    bodyJson = undefined;
  }
  const headersObject: Record<string, string> = {};
  response.headers.forEach((value: string, key: string) => {
    headersObject[key] = value;
  });

  return {
    status: response.status,
    statusText: response.statusText,
    duration,
    headers: headersObject,
    body: text,
    bodyJson,
    ok: response.status >= 200 && response.status < 300,
    url: response.url,
    size: Buffer.byteLength(text, 'utf8')
  };
}

export async function sendRequestWithState(
  request: PlainRequest,
  fileText: string,
  fetchImpl: FetchLike
) {
  const parsed = parseHttpText(fileText, request.fileKey);
  const state = getRuntimeState(request.fileKey);
  recomputeVars(parsed.actions, state);

  const missing: string[] = [];
  const resolvedRequest = applyTemplatesToRequest(request, state, parsed.actions, missing, request.overrides || {});
  const resolvedVars = { ...state.vars, ...(request.overrides || {}) };
  if (missing.length > 0) {
    return { response: null as any, missing, resolvedRequest, resolved: resolvedVars };
  }
  const response = await performRequest(resolvedRequest, fetchImpl);

  if (request.alias) {
    state.responses.set(request.alias, {
      status: response.status,
      statusText: response.statusText,
      headers: toLowercaseHeaders(response.headers),
      bodyText: response.body,
      bodyJson: response.bodyJson,
      url: response.url
    });
  }

  recomputeVars(parsed.actions, state);
  const resolved = {
    ...resolvedVars,
    ...(request.overrides || {})
  };
  return { response, missing, resolvedRequest, resolved: resolvedVars };
}

function toLowercaseHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  Object.entries(headers).forEach(([k, v]) => {
    result[k.toLowerCase()] = v;
  });
  return result;
}
