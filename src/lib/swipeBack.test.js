import { describe, it, expect } from 'vitest';
import { allowsSwipeBack } from './swipeBack';
import { apiUrl, shareOrigin, PUBLIC_ORIGIN } from './siteUrl';

describe('allowsSwipeBack', () => {
  it('is on for pages you drill into', () => {
    for (const p of ['/settings', '/settings/goals', '/recipes/1', '/log/item/2', '/coach/clients', '/fasting']) expect(allowsSwipeBack(p)).toBe(true);
  });
  it('is off on tabs and sign-in', () => {
    for (const p of ['/', '/dashboard', '/food', '/log', '/coach', '/login', '/onboarding/step1']) expect(allowsSwipeBack(p)).toBe(false);
  });
});

describe('addresses in the bundled iPhone app', () => {
  it('sends server calls and shared links to the website', () => {
    expect(apiUrl('/api/x', 'capacitor:')).toBe(`${PUBLIC_ORIGIN}/api/x`);
    expect(apiUrl('/api/x', 'https:')).toBe('/api/x');
    expect(shareOrigin('capacitor://localhost')).toBe(PUBLIC_ORIGIN);
  });
});
