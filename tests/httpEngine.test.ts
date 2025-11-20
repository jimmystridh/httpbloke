import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseHttpText, sendRequestWithState, clearRuntimeState, PlainRequest } from '../src/httpEngine';

const fileKey = '/tmp/sample.http';

beforeEach(() => {
  clearRuntimeState(fileKey);
});

describe('parseHttpText', () => {
  it('parses names, aliases, variables, and start lines', () => {
    const text = `
@base = http://localhost:8080

# @name File Display Name
# Summary line
# Another line

### Initiate a new session
# @name session
# This creates a session
POST {{base}}/session

@token = {{session.response.body.SessionId}}

### Use token
GET {{base}}/data/BokfAarVaelj?mode=list
adm-session: {{token}}
`;
    const parsed = parseHttpText(text, fileKey);
    expect(parsed.requests.length).toBe(2);
    const [session, list] = parsed.requests;
    expect(session.name).toContain('Initiate a new session');
    expect(session.alias).toBe('session');
    expect(session.description).toContain('This creates a session');
    expect(list.method).toBe('GET');
    expect(list.url).toContain('{{base}}');
    expect(parsed.actions.filter(a => a.type === 'setvar').length).toBe(2);
    expect(session.startLine).toBeGreaterThanOrEqual(0);
    expect(parsed.fileName).toBe('File Display Name');
    expect(parsed.fileDescription).toContain('Summary');
  });
});

describe('sendRequestWithState', () => {
  it('resolves templates from vars and response body', async () => {
    const text = `
@base = http://localhost:8080

### Initiate a new session
# @name session
POST {{base}}/session

@adm_session = {{session.response.body.SessionId}}

### Get all accounting years
GET {{base}}/data/BokfAarVaelj?mode=list
adm-session: {{adm_session}}
`;
    const parsed = parseHttpText(text, fileKey);
    const [sessionReq, listReq] = parsed.requests;

    const fetchCalls: any[] = [];
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      fetchCalls.push({ url, init });
      return {
        status: 200,
        statusText: 'OK',
        url,
        headers: {
          forEach(cb: (value: string, key: string) => void) {
            cb('application/json', 'content-type');
          }
        },
        async text() {
          return JSON.stringify({ SessionId: 'ABC123', hello: 'world' });
        }
      };
    });

    // seed session
    await sendRequestWithState(sessionReq as PlainRequest, text, fetchMock as any);
    // next request should resolve placeholders
    const listResult = await sendRequestWithState(listReq as PlainRequest, text, fetchMock as any);

    expect(fetchCalls[0].url).toBe('http://localhost:8080/session');
    expect(fetchCalls[1].url).toBe('http://localhost:8080/data/BokfAarVaelj?mode=list');
    expect(fetchCalls[1].init.headers['adm-session']).toBe('ABC123');
    expect(listResult.missing.length).toBe(0);
  });

  it('reports missing placeholders', async () => {
    const text = `
### Needs missing var
GET https://example.com/thing
X-Auth: {{missing_token}}
`;
    const parsed = parseHttpText(text, fileKey);
    const fetchMock = vi.fn(async (url: string) => ({
      status: 200,
      statusText: 'OK',
      url,
      headers: { forEach(cb: (value: string, key: string) => void) { cb('text/plain', 'content-type'); } },
      async text() { return 'ok'; }
    }));

    const result = await sendRequestWithState(parsed.requests[0] as PlainRequest, text, fetchMock as any);
    expect(result.missing).toContain('missing_token');
  });
});
