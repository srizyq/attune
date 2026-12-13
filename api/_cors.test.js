import { describe, it, expect } from 'vitest';
import { handleCors, returnOrigin, APP_ORIGIN } from './_cors.js';
import { fakeRes } from './_fakes.js';

const req = (method, origin) => ({ method, headers: { origin, host: 'attun3.com' } });

describe('handleCors', () => {
  it('answers the permission check from the iPhone app', () => {
    const res = fakeRes();
    expect(handleCors(req('OPTIONS', APP_ORIGIN), res)).toBe(true);
    expect(res.code).toBe(204);
    expect(res.headers['Access-Control-Allow-Origin']).toBe(APP_ORIGIN);
    expect(res.headers['Access-Control-Allow-Headers']).toContain('Authorization');
  });

  it('lets the real request through with the allow header', () => {
    const res = fakeRes();
    expect(handleCors(req('POST', APP_ORIGIN), res)).toBe(false);
    expect(res.headers['Access-Control-Allow-Origin']).toBe(APP_ORIGIN);
  });

  it('gives other sites nothing', () => {
    const res = fakeRes();
    expect(handleCors(req('OPTIONS', 'https://evil.example'), res)).toBe(false);
    expect(res.headers).toEqual({});
  });

  it('never sends Stripe back to the app address', () => {
    expect(returnOrigin(req('POST', APP_ORIGIN))).toBe('https://attun3.com');
    expect(returnOrigin(req('POST', 'http://localhost:5183'))).toBe('http://localhost:5183');
  });
});
