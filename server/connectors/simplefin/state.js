// Per-credential SimpleFIN state, kept in connector_credentials.sync_state_json:
//
//   banks: { [connId]: { name, accounts: [{ name, currentBalance }], firstSeenAt, decision } }
//
// One entry per bank (Bridge connection) Budgett has seen. Nothing is imported until the user
// says so, because a bank that's already linked another way (e.g. through Plaid) would have
// every transaction imported twice. `decision` is:
//   pending  seen, not yet decided (Settings shows a banner; the user was notified)
//   import   the user chose to import it; syncs keep its institution up to date
//   skip     the user chose not to, or deleted its institution; can still be imported later
const { updateConnectorCredentialSyncState } = require('../../db/queries');
const { parseJson } = require('../parseJson');

function readState(credential) {
  const { pendingConnections, ignoredConnIds, approvedConnIds, ...state } = parseJson(credential.sync_state_json, {});
  const banks = { ...(state.banks || {}) };

  // The shape used before `banks` existed
  for (const p of pendingConnections || []) {
    banks[p.connId] = banks[p.connId] || { name: p.name, accounts: p.accounts, firstSeenAt: p.heldAt, decision: 'pending' };
  }

  for (const connId of ignoredConnIds || []) {
    banks[connId] = { ...banks[connId], decision: 'skip' };
  }

  for (const connId of approvedConnIds || []) {
    banks[connId] = { ...banks[connId], decision: 'import' };
  }

  return { ...state, banks };
}

const saveState = (credentialId, state) => updateConnectorCredentialSyncState(JSON.stringify(state), credentialId);

// Records (or refreshes) what a bank looks like. Returns true if it's one Budgett hadn't seen.
function rememberBank(state, connection, accounts) {
  const existing = state.banks[connection.connId];
  state.banks[connection.connId] = {
    ...existing,
    name: connection.name || existing?.name || null,
    accounts,
    firstSeenAt: existing?.firstSeenAt || new Date().toISOString(),
    decision: existing?.decision || 'pending',
  };
  return !existing;
}

function setDecision(state, connId, decision, fallbackName = null) {
  state.banks[connId] = { accounts: [], firstSeenAt: new Date().toISOString(), name: fallbackName, ...state.banks[connId], decision };
}

module.exports = { readState, saveState, rememberBank, setDecision };
