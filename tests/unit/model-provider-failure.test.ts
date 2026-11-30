import { describe, expect, it } from 'vitest';
import { failureLogLine, httpFailure, transportFailure } from '@scaleinsyght/model-gateway';

// Decision 78: a failed provider call keeps its HTTP status, the provider's error type and code, its request id and
// Retry-After, or that it timed out or could not connect. The provider's message (which can echo the prompt) is dropped.
const SECRET = 'You asked about patient MRN 0012345 in the prompt';
const failed = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('model provider failure details (decision 78)', () => {
  it('keeps a 429 rate limit with its type, code, request id and Retry-After', async () => {
    const error = await httpFailure(failed(429, { error: { type: 'requests', code: 'rate_limit_exceeded', message: SECRET } }, { 'x-request-id': 'req_abc123', 'retry-after': '20' }));
    expect(error.code).toBe('model_provider_rate_limited');
    expect(error.provider).toEqual({ kind: 'http', status: 429, type: 'requests', code: 'rate_limit_exceeded', requestId: 'req_abc123', retryAfter: '20' });
    expect(JSON.stringify(error.provider)).not.toContain('MRN');
    expect(failureLogLine('r-1', error)).toBe('Model provider failure for request r-1: model_provider_rate_limited (http, status 429, type requests, code rate_limit_exceeded, provider request req_abc123, retry after 20)');
  });
  it('keeps a 500 server error, with or without a JSON body', async () => {
    expect((await httpFailure(failed(500, { error: { type: 'server_error', message: SECRET } }, { 'x-request-id': 'req_500' }))).provider).toEqual({ kind: 'http', status: 500, type: 'server_error', requestId: 'req_500' });
    const bare = await httpFailure(new Response('<html>Bad gateway</html>', { status: 502 }));
    expect(bare.code).toBe('model_provider_server_error');
    expect(bare.provider).toEqual({ kind: 'http', status: 502 });
  });
  it('keeps nothing but a short token from the provider', async () => {
    const odd = await httpFailure(failed(400, { error: { type: SECRET, code: 'x'.repeat(200) } }, { 'retry-after': 'now; drop table' }));
    expect(odd.code).toBe('model_provider_request_failed');
    expect(odd.provider).toEqual({ kind: 'http', status: 400 });
  });
  it('tells a timeout from a network failure', () => {
    expect(transportFailure(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))).toMatchObject({ code: 'model_provider_timeout', provider: { kind: 'timeout' } });
    expect(transportFailure(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))).toMatchObject({ code: 'model_provider_unreachable', provider: { kind: 'network', code: 'ECONNRESET' } });
  });
});
