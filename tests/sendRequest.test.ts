import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseHttpText, sendRequestWithState, PlainRequest } from '../src/httpEngine';

const fileKey = '/tmp/send.http';
const sample = `
### Simple
GET https://example.com/api
X-Test: abc

body
`;

describe('sendRequestWithState', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('calls fetch with resolved values', async () => {
    const parsed = parseHttpText(sample, fileKey);
    const req = parsed.requests[0];

    const fetchMock = vi.fn(async (url: string, init: any) => ({
      status: 200,
      statusText: 'OK',
      url,
      headers: { forEach(cb: (value: string, key: string) => void) { cb('text/plain', 'content-type'); } },
      async text() { return 'ok'; }
    }));

    const result = await sendRequestWithState(req as PlainRequest, sample, fetchMock as any);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('https://example.com/api', expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({ 'X-Test': 'abc' })
    }));
    expect(result.response?.status).toBe(200);
    expect(result.missing.length).toBe(0);
  });
});
