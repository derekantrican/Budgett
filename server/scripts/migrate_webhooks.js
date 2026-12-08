// Points every Plaid Item already stored in Budgett's DB at Budgett's webhook URL,
// via /item/webhook/update. No re-link required — just needs each item's access_token.
//
// Usage:
//   node server/scripts/migrate_webhooks.js [webhookUrl] [--dry-run]
//
// If webhookUrl is omitted, uses `<base URL>/api/webhook`, where the base URL is the Base URL setting
// or else BASE_URL from .env (the same address Budgett gives Plaid when linking).

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const { getInstitutionsByProvider } = require('../db/queries');
const { plaidClient, accessTokenOf } = require('../connectors/plaid');
const { getBaseUrl } = require('../helpers/baseUrl');

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const baseUrl = getBaseUrl({ fallback: null });
  const webhookUrl = args.find(a => !a.startsWith('--')) || (baseUrl ? `${baseUrl}/api/webhook` : null);

  if (!webhookUrl) {
    console.error('No webhook URL provided, and neither the Base URL setting nor BASE_URL in .env is set.');
    console.error('Usage: node server/scripts/migrate_webhooks.js [webhookUrl] [--dry-run]');
    process.exit(1);
  }

  const items = getInstitutionsByProvider('plaid');
  if (items.length === 0) {
    console.log('No Plaid institutions found in the database.');
    return;
  }

  console.log(`${dryRun ? '[dry run] ' : ''}Updating ${items.length} item(s) to webhook: ${webhookUrl}`);

  let succeeded = 0;
  let failed = 0;

  for (const item of items) {
    const label = item.name || item.external_id;
    if (dryRun) {
      console.log(`  [dry run] would update ${label} with webhook: ${webhookUrl}`);
      continue;
    }

    try {
      await plaidClient.itemWebhookUpdate({
        access_token: accessTokenOf(item),
        webhook: webhookUrl,
      });
      console.log(`  ok: ${label}`);
      succeeded++;
    }
    catch (err) {
      console.error(`  failed: ${label} - ${err.response?.data?.error_message || err.message}`);
      failed++;
    }
  }

  if (!dryRun) {
    console.log(`Done. ${succeeded} succeeded, ${failed} failed.`);
  }
}

main().then(() => process.exit(0)).catch(err => {
  console.error(err);
  process.exit(1);
});
