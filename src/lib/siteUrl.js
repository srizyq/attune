// The address to put in links people send to others. Anyone who opened the app
// on one of Vercel's own addresses (attune-xyz.vercel.app) would otherwise hand
// out that address, which is long, unfamiliar and not where the app lives.
// localhost stays as it is so development and tests still work.
export const PUBLIC_ORIGIN = 'https://attun3.com';

export function shareOrigin(origin = window.location.origin) {
  try {
    const { protocol, hostname } = new URL(origin);
    // The iPhone app serves its own files from capacitor://localhost, which
    // means nothing to anyone else.
    if (!protocol.startsWith('http')) return PUBLIC_ORIGIN;
    return hostname.endsWith('.vercel.app') ? PUBLIC_ORIGIN : origin;
  } catch {
    return PUBLIC_ORIGIN;
  }
}

// True in the iPhone app, where the files are inside the app itself.
export function isBundledApp(protocol = globalThis.window?.location.protocol) {
  return protocol === 'capacitor:';
}

// Server functions live on the website, so the app has to spell out the address.
export function apiUrl(path, protocol) {
  return isBundledApp(protocol) && path.startsWith('/api/') ? `${PUBLIC_ORIGIN}${path}` : path;
}

// Where emails should send people back to: the website itself when we're on it.
export function returnToOrigin() {
  return isBundledApp() ? PUBLIC_ORIGIN : globalThis.window?.location.origin;
}
