// The iPhone app serves its files from capacitor://localhost, so its calls to
// these functions are cross-origin and the web view asks permission first.
// Underscore-prefixed so Vercel never deploys it as an endpoint.
export const APP_ORIGIN = 'capacitor://localhost';

// Returns true when the request was only that permission check.
export function handleCors(req, res) {
  if (req.headers?.origin !== APP_ORIGIN) return false;
  res.setHeader('Access-Control-Allow-Origin', APP_ORIGIN);
  res.setHeader('Vary', 'Origin');
  if (req.method !== 'OPTIONS') return false;
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.status(204).end();
  return true;
}

// Where to send someone back to after a web page (Stripe): the app's own
// address is not one a browser can open.
export function returnOrigin(req) {
  const { origin, host } = req.headers;
  if (origin === APP_ORIGIN) return 'https://attun3.com';
  return origin || `https://${host}`;
}
