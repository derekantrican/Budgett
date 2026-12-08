const { getSetting } = require('../db/queries');

// The URL this Budgett instance is reached at, for links in notifications and Plaid's webhook.
// The Base URL setting wins; otherwise the BASE_URL env var (which the Railway template sets to
// the service's public domain, so hosted deploys get working links without configuring anything).
// `fallback` is used when neither is set: the dev client by default, or pass null to get null.
function getBaseUrl({ fallback = 'http://localhost:3000' } = {}) {
  const url = getSetting('base_url') || process.env.BASE_URL || fallback;
  return url ? url.replace(/\/+$/, '') : url;
}

module.exports = { getBaseUrl };
