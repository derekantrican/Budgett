// SimpleFIN polling: SimpleFIN can't push, so Budgett pulls each credential on a schedule (about
// every 12h; Bridge expects <= 24 requests/day). One /accounts request per credential is split
// per Bridge connection and handed to core as one snapshot per institution. Banks only become
// institutions once the user chooses to import them (see ./state.js).
const { getConnectorCredentialById, getConnectorCredentialsByProvider, getInstitutionsByConnectorCredential,
  getInstitutionByExternalId, getInstitutionById, createInstitution, updateInstitutionStatus, deleteInstitution,
  updateConnectorCredentialStatus, markConnectorCredentialSynced, deleteConnectorCredential } = require('../../db/queries');
const { getBaseUrl } = require('../../helpers/baseUrl');
const { computeSnapshotWindow, planSnapshotWindow } = require('../../services/snapshot');
const { ingestSnapshot } = require('../../services/sync');
const { findLinkedDuplicates } = require('../../services/duplicates');
const { sendNotifications } = require('../../helpers/notifications');
const { readState, saveState, rememberBank, setDecision } = require('./state');
const logger = require('../../helpers/logger');
const simplefin = require('.');

const POLL_INTERVAL_HOURS = Number(process.env.SIMPLEFIN_POLL_HOURS) || 12;
const CHECK_EVERY_MS = 60 * 60 * 1000;

const inFlight = new Set(); // credential ids currently syncing

// The earliest window any of the credential's institutions needs (one request serves them all).
// `fullWindow` asks for a new institution's initial history too (a bank just chosen for import).
function windowFor(credential, { fullWindow = false } = {}) {
  const windows = getInstitutionsByConnectorCredential(credential.id).map(i => planSnapshotWindow(i));
  if (fullWindow) {
    windows.push(computeSnapshotWindow({}));
  }

  if (windows.length === 0) {
    return computeSnapshotWindow({});
  }

  return {
    startDate: windows.reduce((min, w) => (w.startDate < min ? w.startDate : min), windows[0].startDate),
    endDate: windows.reduce((max, w) => (w.endDate > max ? w.endDate : max), windows[0].endDate),
  };
}

function accountsForConnection(data, connId) {
  return (data.accounts || [])
    .filter(a => simplefin.accountConnId(a) === connId)
    .map(a => ({ name: a.name, currentBalance: a.balance == null || a.balance === '' ? null : Number(a.balance) }));
}

const settingsLink = () => `${getBaseUrl()}/settings`;
const nameOf = (institution) => institution.display_name || institution.name || 'SimpleFIN bank';
const institutionFor = (credentialId, connId) =>
  getInstitutionByExternalId(simplefin.id, simplefin.institutionExternalId(credentialId, connId));

async function setInstitutionStatus(institution, status) {
  if (institution.status === status) {
    return;
  }

  updateInstitutionStatus(status, institution.id);
  if (status === 'login_required') {
    logger.warn('item_login_required', `SimpleFIN connection for ${nameOf(institution)} needs attention in SimpleFIN Bridge`);
    await sendNotifications('item_login_required', { institution: nameOf(institution), settings_link: settingsLink() });
  }
  else if (status === 'ok' && institution.status === 'login_required') {
    logger.info('item_login_repaired', `SimpleFIN connection for ${nameOf(institution)} is working again`);
    await sendNotifications('item_login_repaired', { institution: nameOf(institution) });
  }
}

// Banks seen for the first time on a scheduled sync: tell the user they can choose to import them
async function announceNewBanks(names) {
  if (names.length === 0) {
    return;
  }

  logger.info('simplefin_banks_available', `New bank(s) available through SimpleFIN: ${names.join(', ')}. Not imported until chosen in Settings`);
  await sendNotifications('simplefin_banks_available', { banks: names, settings_link: settingsLink() });
}

// Pull one credential and ingest every bank the user chose to import. Returns a summary; doesn't
// throw for provider errors (they're recorded on the credential / institutions instead).
async function syncCredential(credentialId, io, options = {}) {
  if (inFlight.has(credentialId)) {
    return { skipped: 'already syncing' };
  }

  inFlight.add(credentialId);
  try {
    return await syncCredentialNow(getConnectorCredentialById(credentialId), io, options);
  }
  finally {
    inFlight.delete(credentialId);
  }
}

async function syncCredentialNow(credential, io, { fullWindow = false } = {}) {
  if (!credential) {
    return { skipped: 'credential not found' };
  }

  let data;
  let window;
  try {
    ({ data, window } = await simplefin.fetchWindow(credential, windowFor(credential, { fullWindow })));
  }
  catch (err) {
    const { loginRequired, code, message } = simplefin.classifyError(err);
    updateConnectorCredentialStatus(loginRequired ? 'login_required' : 'error', message, credential.id);
    logger.error('simplefin_sync_failed', `SimpleFIN credential ${credential.id}: ${code || ''} ${message}`.trim());
    if (loginRequired) {
      for (const institution of getInstitutionsByConnectorCredential(credential.id)) {
        await setInstitutionStatus(institution, 'login_required');
      }
    }

    return { error: message };
  }

  updateConnectorCredentialStatus('ok', null, credential.id);

  // errlist (v2) entries may name a connection or account; `errors` (v1, strings) can't be placed
  const errlist = Array.isArray(data.errlist) ? data.errlist : [];
  for (const e of errlist.filter(e => !e.conn_id && !e.account_id)) {
    logger.warn('simplefin_error', `SimpleFIN: ${e.code}: ${e.msg}`);
  }

  for (const msg of (Array.isArray(data.errors) ? data.errors : [])) {
    logger.warn('simplefin_error', `SimpleFIN: ${msg}`);
  }

  const state = readState(credential);
  const summary = { institutions: [], notImported: [], window };
  const newBanks = [];

  for (const connection of simplefin.connectionsOf(data)) {
    const label = connection.name || connection.connId;
    if (rememberBank(state, connection, accountsForConnection(data, connection.connId))) {
      newBanks.push(label);
    }

    let institution = institutionFor(credential.id, connection.connId);
    if (!institution && state.banks[connection.connId].decision !== 'import') {
      summary.notImported.push(label);
      continue;
    }

    if (!institution) {
      const externalId = simplefin.institutionExternalId(credential.id, connection.connId);
      const id = createInstitution(simplefin.id, externalId, '{}', connection.name, connection.orgId, credential.id).lastInsertRowid;
      institution = getInstitutionById(id);
      logger.info('institution_added', `New SimpleFIN bank: ${label}`);
    }

    const connErrors = errlist.filter(e => e.conn_id === connection.connId && !e.account_id);
    const authError = connErrors.find(e => String(e.code).startsWith('con.auth'));
    for (const e of connErrors) {
      logger.warn('simplefin_error', `SimpleFIN ${nameOf(institution)}: ${e.code}: ${e.msg}`);
    }

    if (authError) {
      // Bridge can't reach this bank; whatever data came back may be stale or partial, so don't
      // let it remove anything
      await setInstitutionStatus(institution, 'login_required');
      summary.institutions.push({ id: institution.id, name: nameOf(institution), status: 'login_required' });
      continue;
    }

    const failedAccountIds = new Set(errlist.filter(e => e.account_id).map(e => e.account_id));
    for (const e of errlist.filter(e => e.account_id)) {
      logger.warn('simplefin_error', `SimpleFIN account ${e.account_id}: ${e.code}: ${e.msg}`);
    }

    const snapshot = simplefin.snapshotForConnection(data, connection.connId, window, { skipAccountIds: failedAccountIds });
    const changes = await ingestSnapshot(institution, snapshot, io);
    await setInstitutionStatus(getInstitutionById(institution.id), 'ok');
    summary.institutions.push({
      id: institution.id, name: nameOf(institution), status: 'ok',
      added: changes.added.length, modified: changes.modified.length, removed: changes.removed.length,
    });
  }

  saveState(credential.id, state);
  markConnectorCredentialSynced(credential.id);
  await announceNewBanks(newBanks);
  return summary;
}

// Every bank linked in SimpleFIN Bridge, per credential, with whether it's imported. Asks Bridge
// for the current list (balances only, cached for a while - see fetchBalances), so banks linked
// since the last sync show up straight away; the user is looking at the list, so no notification.
// [{ id, status, last_error, last_synced_at, error?, banks: [{ conn_id, name, status, institution_id,
//   accounts: [{ name, current_balance }], duplicates }] }]
async function listBanks() {
  const results = [];
  for (const credential of getConnectorCredentialsByProvider(simplefin.id)) {
    const state = readState(credential);
    let error = null;
    let liveConnIds = null;
    try {
      const data = await simplefin.fetchBalances(credential);
      const connections = simplefin.connectionsOf(data);
      for (const connection of connections) {
        rememberBank(state, connection, accountsForConnection(data, connection.connId));
      }

      liveConnIds = new Set(connections.map(c => c.connId));
      saveState(credential.id, state);
    }
    catch (err) {
      error = simplefin.classifyError(err).message;
    }

    const banks = Object.entries(state.banks)
      // Banks since removed from Bridge only matter if they were imported (their history stays)
      .filter(([connId]) => !liveConnIds || liveConnIds.has(connId) || institutionFor(credential.id, connId))
      .map(([connId, bank]) => {
        const institution = institutionFor(credential.id, connId);
        const accounts = bank.accounts || [];
        return {
          conn_id: connId,
          name: institution ? nameOf(institution) : (bank.name || connId),
          status: institution ? 'imported' : bank.decision,
          institution_id: institution?.id || null,
          first_seen_at: bank.firstSeenAt || null,
          accounts: accounts.map(a => ({ name: a.name, current_balance: a.currentBalance })),
          duplicates: institution ? [] : findLinkedDuplicates(bank.name, accounts),
        };
      })
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));

    results.push({
      id: credential.id,
      status: credential.status,
      last_error: credential.last_error,
      last_synced_at: credential.last_synced_at,
      error,
      banks,
    });
  }

  return results;
}

// Banks seen but not yet decided on, across every credential (for Settings' banner)
function listPendingBanks() {
  return getConnectorCredentialsByProvider(simplefin.id).flatMap(credential =>
    Object.entries(readState(credential).banks)
      .filter(([connId, bank]) => bank.decision === 'pending' && !institutionFor(credential.id, connId))
      .map(([connId, bank]) => ({
        credential_id: credential.id,
        conn_id: connId,
        name: bank.name || connId,
        duplicates: findLinkedDuplicates(bank.name, bank.accounts || []),
      })));
}

// Import (`importConnIds`) or skip (`skipConnIds`) banks. Importing runs a sync straight away so
// the new institutions fill in.
async function chooseBanks(credentialId, { importConnIds = [], skipConnIds = [] }, io) {
  const credential = getConnectorCredentialById(credentialId);
  if (!credential) {
    return { error: 'not found' };
  }

  const state = readState(credential);
  for (const connId of importConnIds) {
    setDecision(state, connId, 'import');
  }

  for (const connId of skipConnIds) {
    setDecision(state, connId, 'skip');
  }

  saveState(credentialId, state);
  if (skipConnIds.length > 0) {
    logger.info('simplefin_banks_skipped', `SimpleFIN credential ${credentialId}: not importing ${skipConnIds.join(', ')}`);
  }

  if (importConnIds.length > 0) {
    const result = await syncCredential(credentialId, io, { fullWindow: true });
    if (result.error) {
      return { error: result.error };
    }
  }

  return {};
}

// Forget a SimpleFIN connection: its access URL and every institution imported through it
function disconnect(credentialId, { deleteTransactions = false } = {}) {
  const credential = getConnectorCredentialById(credentialId);
  if (!credential) {
    return { error: 'not found' };
  }

  const institutions = getInstitutionsByConnectorCredential(credentialId);
  for (const institution of institutions) {
    deleteInstitution(institution.id, deleteTransactions);
  }

  deleteConnectorCredential(credentialId);
  simplefin.forgetCredential(credentialId);
  logger.info('simplefin_disconnected', `SimpleFIN credential ${credentialId} disconnected; removed ${institutions.length} institution(s)`
    + (deleteTransactions ? ' and their transactions' : ''));
  return { removedInstitutions: institutions.length };
}

const POLL_INTERVAL_MS = POLL_INTERVAL_HOURS * 60 * 60 * 1000;

// `minAgeMs` lets a caller treat a credential as due sooner than the normal poll interval (the
// wake-up endpoint does, so a scheduled wake-up landing just before the 12h mark doesn't skip a
// whole cycle).
const isDue = (credential, now = Date.now(), minAgeMs = POLL_INTERVAL_MS) =>
  !credential.last_synced_at
  || now - new Date(`${credential.last_synced_at.replace(' ', 'T')}Z`).getTime() >= minAgeMs;

const getDueCredentials = (minAgeMs = POLL_INTERVAL_MS) =>
  getConnectorCredentialsByProvider(simplefin.id).filter(c => isDue(c, Date.now(), minAgeMs));

async function syncDueCredentials(io, { minAgeMs = POLL_INTERVAL_MS } = {}) {
  for (const credential of getDueCredentials(minAgeMs)) {
    try {
      await syncCredential(credential.id, io);
    }
    catch (err) {
      logger.error('simplefin_sync_error', `SimpleFIN credential ${credential.id}: ${err.message}`);
    }
  }
}

// Check hourly for credentials whose last sync is POLL_INTERVAL_HOURS old. Checking (rather than
// a fixed 12h timer) means restarts don't reset or skip the schedule. The first check runs a
// random few minutes after startup, as Bridge asks clients not to all fetch at the same moment.
function startScheduler(io) {
  const run = () => syncDueCredentials(io).catch(err => logger.error('simplefin_sync_error', err.message));
  setTimeout(() => {
    run();
    setInterval(run, CHECK_EVERY_MS).unref();
  }, (1 + Math.random() * 9) * 60 * 1000).unref();
}

module.exports = { syncCredential, syncDueCredentials, getDueCredentials, startScheduler, isDue, listBanks, listPendingBanks, chooseBanks,
  disconnect };
