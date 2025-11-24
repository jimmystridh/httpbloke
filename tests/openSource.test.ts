import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseHttpText } from '../src/httpEngine';
import { openSource } from '../src/extension';

vi.mock('vscode', () => {
  const fakeRange = class {
    constructor(public startLine: number, public startChar: number, public endLine: number, public endChar: number) {}
    get start() {
      return { line: this.startLine, character: this.startChar };
    }
    get end() {
      return { line: this.endLine, character: this.endChar };
    }
  };
  const fileBuffers: Record<string, string> = {};
  const fs = {
    readFile: vi.fn(async (uri: any) => {
      const text = fileBuffers[uri.fsPath] || '';
      return Buffer.from(text);
    })
  };
  const openTextDocument = vi.fn(async (uri: any) => ({ uri }));
  const showTextDocument = vi.fn(async (doc: any) => ({
    document: doc,
    selection: undefined as any,
    revealRange: vi.fn()
  }));
  return {
    workspace: { openTextDocument, fs },
    window: { showTextDocument },
    Range: fakeRange,
    Selection: class {
      constructor(public start: any, public end: any) {}
    },
    TextEditorRevealType: { AtTop: 0 },
    Uri: { file: (p: string) => ({ fsPath: p, toString: () => p }) }
  };
});

describe('openSource', () => {
  const filePath = '/tmp/sample.http';
  const sample = `
# Heading

### First call
# @name first
GET https://example.com/path

`;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens the document at the request start line', async () => {
    const parsed = parseHttpText(sample, filePath);
    const req = parsed.requests[0];
    const request = { ...req, startLine: undefined, file: { fsPath: filePath, toString: () => filePath } as any };

    const vscode = await import('vscode');
    (vscode.workspace as any).fs.readFile.mockResolvedValue(Buffer.from(sample));

    await openSource(request as any);

    const showTextDocument = (vscode.window as any).showTextDocument;
    expect(showTextDocument).toHaveBeenCalled();
    const editor = showTextDocument.mock.results[0].value;
    const selection = await editor.then ? await editor : editor;
    expect(selection.selection.start.line).toBe(req.startLine);
  });
});
