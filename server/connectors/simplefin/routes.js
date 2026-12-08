// SimpleFIN-specific HTTP flows, mounted at /api/connectors/simplefin.
const router = require('express').Router();
const { createConnectorCredential, getConnectorCredentialsByProvider } = require('../../db/queries');
const { syncCredential, syncDueCredentials, getDueCredentials, listBanks, listPendingBanks, chooseBanks, disconnect } = require('./sync');
const logger = require('../../helpers/logger');
const simplefin = require('.');

const MIN_MANUAL_SYNC_GAP_MS = 15 * 60 * 1000; // manual syncs share Bridge's ~24/day quota
const WAKE_MIN_AGE_MS = 60 * 60 * 1000; // a wake-up syncs anything not synced in the last hour
const WAKE_MAX_JITTER_MS = 2 * 60 * 1000;
let wakeSyncPending = false;

// POST /api/connectors/simplefin/connections { setup_token }
// One-time setup: claims the setup token for an access URL and stores it. Nothing is imported
// yet; the response lists the banks linked in SimpleFIN Bridge (as GET /banks does) for the user
// to choose from.
router.post('/connections', async (req, res) => {
  const { setup_token: setupToken } = req.body || {};
  if (!setupToken) {
    return res.status(400).json({ error: 'setup_token is required' });
  }

  let accessUrl;
  try {
    accessUrl = await simplefin.client.claimAccessUrl(setupToken);
  }
  catch (err) {
    logger.error('simplefin_claim_failed', err.message);
    return res.status(err.status === 400 || err.status === 403 ? 400 : 502).json({ error: err.message });
  }

  // The setup token is spent now, so keep the access URL even if listing the banks fails
  const credentialId = createConnectorCredential(simplefin.id, JSON.stringify({ access_url: accessUrl })).lastInsertRowid;
  logger.info('simplefin_connected', `Connected SimpleFIN credential ${credentialId}`);

  const connections = await listBanks();
  res.status(201).json({ id: credentialId, connections });
});

// GET /api/connectors/simplefin/banks - every SimpleFIN connection and the banks linked in it
// (imported, pending or skipped); an empty list means SimpleFIN isn't set up yet
router.get('/banks', async (req, res) => {
  res.json(await listBanks());
});

// GET /api/connectors/simplefin/pending - banks seen but not yet imported or skipped
router.get('/pending', (req, res) => {
  res.json(listPendingBanks());
});

// POST /api/connectors/simplefin/banks/choose { credential_id, import: [conn_id], skip: [conn_id] }
router.post('/banks/choose', async (req, res) => {
  const { credential_id: credentialId, import: importConnIds = [], skip: skipConnIds = [] } = req.body || {};
  if (!credentialId || !Array.isArray(importConnIds) || !Array.isArray(skipConnIds)) {
    return res.status(400).json({ error: 'credential_id, import and skip are required' });
  }

  const result = await chooseBanks(Number(credentialId), { importConnIds, skipConnIds }, req.io);
  if (result.error === 'not found') {
    return res.status(404).json({ error: 'SimpleFIN connection not found' });
  }

  if (result.error) {
    return res.status(502).json({ error: `Saved your choices, but the sync failed: ${result.error}` });
  }

  res.json(result);
});

// DELETE /api/connectors/simplefin/connections/:id[?delete_transactions=true]
// Disconnects SimpleFIN: forgets the access URL and removes every institution imported through
// it (keeping their transactions as manual ones unless delete_transactions is set)
router.delete('/connections/:id', (req, res) => {
  const result = disconnect(Number(req.params.id), { deleteTransactions: req.query.delete_transactions === 'true' });
  if (result.error) {
    return res.status(404).json({ error: 'SimpleFIN connection not found' });
  }

  res.json(result);
});

// POST /api/connectors/simplefin/sync - sync every SimpleFIN credential now
router.post('/sync', async (req, res) => {
  const credentials = getConnectorCredentialsByProvider(simplefin.id);
  const recent = credentials.filter(c => c.last_synced_at
    && Date.now() - new Date(`${c.last_synced_at.replace(' ', 'T')}Z`).getTime() < MIN_MANUAL_SYNC_GAP_MS);
  if (credentials.length > 0 && recent.length === credentials.length) {
    return res.status(429).json({ error: 'SimpleFIN synced in the last 15 minutes; try again later (SimpleFIN allows about 24 requests a day)' });
  }

  const results = [];
  for (const credential of credentials.filter(c => !recent.includes(c))) {
    results.push({ id: credential.id, ...(await syncCredential(credential.id, req.io)) });
  }

  res.json({ results });
});

// POST /api/connectors/simplefin/wake - for hosts that sleep idle services (e.g. Railway's
// serverless mode), where the hourly scheduler can't run. An external cron calls this to wake the
// server, and it syncs every credential not synced in the last hour.
//
// Public (no login or API key) so the cron needs no secrets: the most a caller can do is make a
// sync happen early, at most once an hour per credential. The sync starts after a random delay of
// up to 2 minutes, because every deploy of the template shares the same cron schedule and Bridge
// asks clients not to all fetch at the same moment. Railway can put a service back to sleep as
// soon as 5 minutes after its last outbound traffic, so the delay has to stay well under that.
router.post('/wake', (req, res) => {
  const due = getDueCredentials(WAKE_MIN_AGE_MS).length;
  if (due === 0 || wakeSyncPending) {
    return res.json({ due, scheduled: false });
  }

  wakeSyncPending = true;
  const delayMs = Math.round(Math.random() * WAKE_MAX_JITTER_MS);
  setTimeout(() => {
    syncDueCredentials(req.io, { minAgeMs: WAKE_MIN_AGE_MS })
      .catch(err => logger.error('simplefin_sync_error', err.message))
      .finally(() => { wakeSyncPending = false; });
  }, delayMs);

  logger.info('simplefin_wake', `Wake-up request: syncing ${due} SimpleFIN credential(s) in ${Math.round(delayMs / 1000)}s`);
  res.status(202).json({ due, scheduled: true, delay_seconds: Math.round(delayMs / 1000) });
});

module.exports = { router };
