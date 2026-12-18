const { getDb } = require('./init');

// Helper: run a query that modifies data, returns { lastInsertRowid, changes }
function run(sql, params = []) {
  const db = getDb();
  const result = db.prepare(sql).run(...params);
  return {
    lastInsertRowid: result.lastInsertRowid,
    changes: result.changes,
  };
}

// Helper: get one row
function get(sql, params = []) {
  const db = getDb();
  return db.prepare(sql).get(...params) || null;
}

// Helper: get all rows
function all(sql, params = []) {
  const db = getDb();
  return db.prepare(sql).all(...params);
}

function initQueries() {
  const db = getDb();
  // (Schema changes live in db/migrations and run from db/init.js — the ad-hoc ALTER list that
  // used to be here is folded into 0001_baseline.)

  // Assign random colors to categories that don't have one
  const palette = [
    '#FF6B6B', '#4ECDC4', '#45B7D1', '#96CEB4', '#FFEAA7',
    '#DDA0DD', '#98D8C8', '#F7DC6F', '#BB8FCE', '#85C1E9',
    '#F1948A', '#82E0AA', '#F8C471', '#AED6F1', '#D2B4DE',
    '#A3E4D7', '#FAD7A0', '#D5DBDB', '#F9E79F', '#A9CCE3',
  ];
  const noColor = db.prepare("SELECT id FROM categories WHERE color IS NULL OR color = ''").all();
  for (const row of noColor) {
    const color = palette[Math.floor(Math.random() * palette.length)];
    db.prepare('UPDATE categories SET color = ? WHERE id = ?').run(color, row.id);
  }

  // Budget expressions now require a leading "=" to be evaluated as a formula (matching
  // transaction split formulas) - plain numbers still work as-is with no prefix, but anything
  // using operators/variables needs "=" prepended or it would now be misread as just its
  // leading number (e.g. "-150*sundays" -> -150). Idempotent: only touches rows that are
  // neither already "="-prefixed nor a plain number.
  const isPlainNumber = (s) => /^-?\d+(\.\d+)?$/.test(s);
  const needsEquals = db.prepare(
    "SELECT id, budgeted_amount_expression FROM categories WHERE budgeted_amount_expression IS NOT NULL AND budgeted_amount_expression != ''"
  ).all();
  for (const row of needsEquals) {
    const expr = row.budgeted_amount_expression.trim();
    if (!expr.startsWith('=') && !isPlainNumber(expr)) {
      db.prepare('UPDATE categories SET budgeted_amount_expression = ? WHERE id = ?').run(`=${expr}`, row.id);
    }
  }
}

// --- Query functions ---

// Institutions (one bank as Budgett sees it; for Plaid, one per item)
// `connectorCredentialId`: set when the institution is fed by a connector-level credential
// (SimpleFIN), whose secret then lives in connector_credentials rather than credentialsJson.
const createInstitution = (provider, externalId, credentialsJson, instName, instId, connectorCredentialId = null) =>
  run('INSERT INTO institutions (provider, external_id, credentials_json, name, provider_institution_id, connector_credential_id) VALUES (?, ?, ?, ?, ?, ?)',
    [provider, externalId, credentialsJson, instName, instId, connectorCredentialId]);
const getInstitutionsByConnectorCredential = (connectorCredentialId) =>
  all('SELECT * FROM institutions WHERE connector_credential_id = ?', [connectorCredentialId]);

// Connector credentials (one login feeding several institutions, e.g. a SimpleFIN access URL)
const createConnectorCredential = (provider, credentialsJson) =>
  run('INSERT INTO connector_credentials (provider, credentials_json) VALUES (?, ?)', [provider, credentialsJson]);
const getConnectorCredentialById = (id) =>
  get('SELECT * FROM connector_credentials WHERE id = ?', [id]);
const getConnectorCredentialsByProvider = (provider) =>
  all('SELECT * FROM connector_credentials WHERE provider = ?', [provider]);
const updateConnectorCredentialSyncState = (syncStateJson, id) => {
  run("UPDATE connector_credentials SET sync_state_json = ?, updated_at = datetime('now') WHERE id = ?", [syncStateJson, id]);
};

const updateConnectorCredentialStatus = (status, lastError, id) => {
  run("UPDATE connector_credentials SET status = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?", [status, lastError, id]);
};

const markConnectorCredentialSynced = (id) => {
  run("UPDATE connector_credentials SET last_synced_at = datetime('now'), updated_at = datetime('now') WHERE id = ?", [id]);
};

const deleteConnectorCredential = (id) => {
  run('UPDATE institutions SET connector_credential_id = NULL WHERE connector_credential_id = ?', [id]);
  run('DELETE FROM connector_credentials WHERE id = ?', [id]);
};
const getAllInstitutions = () =>
  all('SELECT * FROM institutions');
const getInstitutionsByProvider = (provider) =>
  all('SELECT * FROM institutions WHERE provider = ?', [provider]);
const getInstitutionById = (id) =>
  get('SELECT * FROM institutions WHERE id = ?', [id]);
const getInstitutionByExternalId = (provider, externalId) =>
  get('SELECT * FROM institutions WHERE provider = ? AND external_id = ?', [provider, externalId]);
const updateInstitutionSyncState = (syncStateJson, institutionId) => {
  run("UPDATE institutions SET sync_state_json = ?, updated_at = datetime('now') WHERE id = ?", [syncStateJson, institutionId]);
};

const markInstitutionSynced = (institutionId) => {
  run("UPDATE institutions SET last_synced_at = datetime('now') WHERE id = ?", [institutionId]);
};

const updateInstitutionStatus = (status, institutionId) => {
  run("UPDATE institutions SET status = ?, updated_at = datetime('now') WHERE id = ?", [status, institutionId]);
};

const deleteInstitution = (institutionId, deleteTransactions) => {
  const accounts = all('SELECT id FROM accounts WHERE institution_id = ?', [institutionId]);
  const accountIds = accounts.map(a => a.id);

  if (accountIds.length > 0) {
    const placeholders = accountIds.map(() => '?').join(',');
    if (deleteTransactions) {
      // Delete splits for transactions on these accounts
      run(`DELETE FROM transaction_splits WHERE transaction_id IN (SELECT id FROM transactions WHERE account_id IN (${placeholders}))`, accountIds);
      // Delete transactions
      run(`DELETE FROM transactions WHERE account_id IN (${placeholders})`, accountIds);
    }
    else {
      // Nullify account references so transactions are kept
      run(`UPDATE transactions SET account_id = NULL, updated_at = datetime('now') WHERE account_id IN (${placeholders})`, accountIds);
    }

    // Delete accounts
    run(`DELETE FROM accounts WHERE institution_id = ?`, [institutionId]);
  }

  // Delete the institution
  run('DELETE FROM institutions WHERE id = ?', [institutionId]);
};

// Accounts
// `acct` is a connector NormalizedAccount (see connectors/index.js)
const createAccount = (institutionId, acct) =>
  run('INSERT INTO accounts (institution_id, external_id, name, official_name, type, subtype, mask, current_balance, available_balance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [institutionId, acct.externalId, acct.name, acct.officialName ?? null, acct.type ?? null, acct.subtype ?? null,
      acct.mask ?? null, acct.currentBalance ?? null, acct.availableBalance ?? null]);
const getAccountsByInstitution = (institutionId) =>
  all('SELECT * FROM accounts WHERE institution_id = ? AND is_deleted = 0', [institutionId]);
const getAllAccounts = () =>
  all('SELECT * FROM accounts WHERE is_deleted = 0');
const getAccountByExternalId = (institutionId, externalAccountId) =>
  get('SELECT * FROM accounts WHERE institution_id = ? AND external_id = ?', [institutionId, externalAccountId]);
// `acct` is a connector NormalizedAccount. Also fills in type/subtype if they were never stored
// (accounts linked before Budgett recorded them).
const updateAccountBalance = (id, acct) => {
  run(`UPDATE accounts SET current_balance = ?, available_balance = ?, type = COALESCE(type, ?), subtype = COALESCE(subtype, ?),
       updated_at = datetime('now') WHERE id = ?`,
  [acct.currentBalance ?? null, acct.availableBalance ?? null, acct.type ?? null, acct.subtype ?? null, id]);
};
const getAccountTransactionCount = (accountId) =>
  get('SELECT COUNT(*) as count FROM transactions WHERE account_id = ? AND is_removed = 0', [accountId]).count;

// Called when an account is no longer provided by its institution (e.g. deselected via Plaid
// Link update mode) — there's nothing to re-sync, only local cleanup is needed.
const removeAccounts = (accountIds, deleteTransactions) => {
  if (accountIds.length === 0) {
    return;
  }

  const placeholders = accountIds.map(() => '?').join(',');
  if (deleteTransactions) {
    run(`DELETE FROM transaction_splits WHERE transaction_id IN (SELECT id FROM transactions WHERE account_id IN (${placeholders}))`, accountIds);
    run(`DELETE FROM transactions WHERE account_id IN (${placeholders})`, accountIds);
    run(`DELETE FROM accounts WHERE id IN (${placeholders})`, accountIds);
  }
  else {
    // Soft delete — keeps transactions and their account reference intact for historical display.
    run(`UPDATE accounts SET is_deleted = 1, updated_at = datetime('now') WHERE id IN (${placeholders})`, accountIds);
  }
};

// Transactions
// `providerMerchant`: pass the same name as `merchant` when sync creates the row (see
// SYNC_MERCHANT below); leave null for user-entered transactions.
const createTransaction = (externalId, externalPendingId, accountId, date, merchant, amount, isPending, providerCategory, rawJson, providerMerchant = null) =>
  run('INSERT INTO transactions (external_id, external_pending_id, account_id, date, merchant, amount, is_pending, provider_category, raw_json, provider_merchant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [externalId, externalPendingId, accountId, date, merchant, amount, isPending, providerCategory, rawJson, providerMerchant]);

// Sync-side merchant refresh. `provider_merchant` is the name sync last wrote; while `merchant`
// still equals it the user hasn't edited the name and sync may replace it (both columns get the
// new name). Once they differ, the user's name wins and both columns are left as they are.
// SQLite evaluates every SET expression against the row's old values, so the two CASEs agree.
// Takes the new name twice as parameters.
const SYNC_MERCHANT = `merchant = CASE WHEN merchant IS provider_merchant THEN ? ELSE merchant END,
       provider_merchant = CASE WHEN merchant IS provider_merchant THEN ? ELSE provider_merchant END`;
const getTransactionByExternalId = (externalId) =>
  get('SELECT * FROM transactions WHERE external_id = ?', [externalId]);
const getTransactionByExternalPendingId = (externalPendingId) =>
  get('SELECT * FROM transactions WHERE external_pending_id = ?', [externalPendingId]);
const getTransactionsByDateRange = (startDate, endDate) =>
  all(`SELECT t.*, COALESCE(a.display_name, a.name) as account_name, ts.category_id, ts.notes as split_notes, ts.amount as split_amount, ts.amount_formula as split_amount_formula, c.name as category_name
       FROM transactions t LEFT JOIN accounts a ON t.account_id = a.id
       LEFT JOIN transaction_splits ts ON t.id = ts.transaction_id
       LEFT JOIN categories c ON ts.category_id = c.id
       WHERE t.date >= ? AND t.date <= ? AND t.is_removed = 0 AND t.is_hidden = 0
       AND (a.hide_from_transactions = 0 OR a.hide_from_transactions IS NULL)
       ORDER BY t.date ASC`, [startDate, endDate]);
const getTransactionRowsById = (id) =>
  all(`SELECT t.*, COALESCE(a.display_name, a.name) as account_name, ts.category_id, ts.notes as split_notes, ts.amount as split_amount, ts.amount_formula as split_amount_formula, c.name as category_name
       FROM transactions t LEFT JOIN accounts a ON t.account_id = a.id
       LEFT JOIN transaction_splits ts ON t.id = ts.transaction_id
       LEFT JOIN categories c ON ts.category_id = c.id
       WHERE t.id = ?`, [id]);
const getHiddenTransactionsByDateRange = (startDate, endDate) =>
  all(`SELECT t.*, COALESCE(a.display_name, a.name) as account_name, ts.category_id, ts.notes as split_notes, ts.amount as split_amount, ts.amount_formula as split_amount_formula, c.name as category_name
       FROM transactions t LEFT JOIN accounts a ON t.account_id = a.id
       LEFT JOIN transaction_splits ts ON t.id = ts.transaction_id
       LEFT JOIN categories c ON ts.category_id = c.id
       WHERE t.date >= ? AND t.date <= ? AND t.is_removed = 0
       AND (t.is_hidden = 1 OR a.hide_from_transactions = 1)
       ORDER BY t.date ASC`, [startDate, endDate]);
const softRemoveTransaction = (externalId) => {
  return run("UPDATE transactions SET is_removed = 1, updated_at = datetime('now') WHERE external_id = ?", [externalId]);
};

const restoreTransaction = (externalId) => {
  run("UPDATE transactions SET is_removed = 0, updated_at = datetime('now') WHERE external_id = ?", [externalId]);
};

// A transaction counts as missing a category if it has no splits at all, or if any of its
// splits has a null category_id (e.g. after a category is deleted via the "disassociate"
// option). The display subqueries below prefer that null-category split, when one exists,
// over an already-categorized sibling split, so "Fix" shows/edits the actual problem split.
//
// split_mismatch flags a transaction whose splits don't add up to its amount. The usual cause
// is a pending charge that was categorized and then posted for a different amount (e.g. a
// restaurant tip): pending→posted promotion updates the transaction amount but not its splits.
const SPLIT_MISMATCH_SQL = `(SELECT ABS(SUM(ts.amount) - t.amount) >= 0.005
       FROM transaction_splits ts WHERE ts.transaction_id = t.id HAVING COUNT(*) > 0)`;
const getIncompleteTransactions = () =>
  all(`SELECT t.*, COALESCE(a.display_name, a.name) as account_name,
       (SELECT COUNT(*) FROM transaction_splits ts2 WHERE ts2.transaction_id = t.id) as split_count,
       (SELECT ROUND(SUM(ts2.amount), 2) FROM transaction_splits ts2 WHERE ts2.transaction_id = t.id) as split_total,
       COALESCE(${SPLIT_MISMATCH_SQL}, 0) as split_mismatch,
       (SELECT ts2.category_id FROM transaction_splits ts2 WHERE ts2.transaction_id = t.id
          ORDER BY (ts2.category_id IS NULL) DESC LIMIT 1) as split_category_id,
       (SELECT c.name FROM transaction_splits ts2 LEFT JOIN categories c ON ts2.category_id = c.id
          WHERE ts2.transaction_id = t.id ORDER BY (ts2.category_id IS NULL) DESC LIMIT 1) as category_name,
       (SELECT ts2.notes FROM transaction_splits ts2 WHERE ts2.transaction_id = t.id
          ORDER BY (ts2.category_id IS NULL) DESC LIMIT 1) as notes,
       CASE WHEN t.external_id IS NULL THEN 1 ELSE 0 END as missing_external_id,
       CASE WHEN t.merchant IS NULL OR t.merchant = '' THEN 1 ELSE 0 END as missing_merchant,
       CASE WHEN t.account_id IS NULL THEN 1 ELSE 0 END as missing_account,
       CASE WHEN NOT EXISTS (SELECT 1 FROM transaction_splits ts WHERE ts.transaction_id = t.id)
              OR EXISTS (SELECT 1 FROM transaction_splits ts WHERE ts.transaction_id = t.id AND ts.category_id IS NULL)
            THEN 1 ELSE 0 END as missing_category
     FROM transactions t LEFT JOIN accounts a ON t.account_id = a.id
     WHERE t.is_removed = 0 AND t.is_hidden = 0 AND (
       t.external_id IS NULL
       OR t.merchant IS NULL OR t.merchant = ''
       OR t.account_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM transaction_splits ts WHERE ts.transaction_id = t.id)
       OR EXISTS (SELECT 1 FROM transaction_splits ts WHERE ts.transaction_id = t.id AND ts.category_id IS NULL)
       OR COALESCE(${SPLIT_MISMATCH_SQL}, 0) = 1
     )
     AND (
       t.external_id IS NULL
       OR a.hide_from_transactions IS NULL
       OR a.hide_from_transactions = 0
     )
     ORDER BY t.date DESC`);

// Transfer pairs (is_transfer=1, linked_transaction_id set on both sides) within the last
// `days` days. The link is bidirectional — both rows point at each other — so anchor on the
// negative (outgoing) leg only, to avoid returning each pair twice. Deliberately does NOT
// filter is_hidden: transfer legs are commonly hidden from the main Transactions view by
// design, and this view exists specifically to surface them anyway.
const getMoneyMovement = (days = 30) =>
  all(`SELECT
      t.id, t.date, t.amount,
      COALESCE(fa.display_name, fa.name) as from_name, fa.mask as from_mask,
      fi.display_icon_url as from_icon_url, fi.logo as from_logo, fi.color as from_color,
      lt.id as to_id,
      COALESCE(ta.display_name, ta.name) as to_name, ta.mask as to_mask,
      ti.display_icon_url as to_icon_url, ti.logo as to_logo, ti.color as to_color
    FROM transactions t
    JOIN transactions lt ON t.linked_transaction_id = lt.id
    LEFT JOIN accounts fa ON t.account_id = fa.id
    LEFT JOIN institutions fi ON fa.institution_id = fi.id
    LEFT JOIN accounts ta ON lt.account_id = ta.id
    LEFT JOIN institutions ti ON ta.institution_id = ti.id
    WHERE t.is_transfer = 1 AND t.amount < 0 AND t.is_removed = 0 AND lt.is_removed = 0
      AND t.date >= date('now', ?)
    ORDER BY t.date DESC`, [`-${days} days`]);

// The pre-post ("pending") external id is recorded in external_pending_id when the row is
// promoted, for two reasons: a delayed "remove" webhook for the old id can still be
// reconciled via getTransactionByExternalPendingId (see processRemovedTransaction), and downstream
// consumers that keyed off the old id can still find the row.
const updateTransactionFromPending = (externalId, amount, id, previousExternalId, merchant) => {
  run(`UPDATE transactions SET external_id = ?, external_pending_id = ?, is_pending = 0,
       amount = ?, ${SYNC_MERCHANT}, updated_at = datetime('now') WHERE id = ?`,
  [externalId, previousExternalId, amount, merchant, merchant, id]);
};

const updateTransactionProviderData = (amount, merchant, providerCategory, rawJson, externalId) => {
  run(`UPDATE transactions SET amount = ?, ${SYNC_MERCHANT}, provider_category = ?, raw_json = ?, updated_at = datetime('now')
       WHERE external_id = ?`, [amount, merchant, merchant, providerCategory, rawJson, externalId]);
};

// For providers that keep the same id when a pending transaction posts (snapshot connectors)
const setTransactionPending = (isPending, externalId) => {
  run(`UPDATE transactions SET is_pending = ?, updated_at = datetime('now') WHERE external_id = ?`,
    [isPending ? 1 : 0, externalId]);
};

// Snapshot diffing (services/snapshot.js): the bank-linked transactions an institution's
// accounts already have, so a snapshot can be compared against them.
const sqlInList = (values) => values.map(() => '?').join(', ');
const getLinkedTransactionsForAccounts = (accountIds, startDate, endDate) =>
  accountIds.length === 0 ? [] :
    all(`SELECT * FROM transactions WHERE external_id IS NOT NULL AND account_id IN (${sqlInList(accountIds)})
         AND date >= ? AND date <= ?`, [...accountIds, startDate, endDate]);
const getOldestPendingDate = (accountIds) =>
  accountIds.length === 0 ? null :
    get(`SELECT MIN(date) AS date FROM transactions WHERE is_pending = 1 AND is_removed = 0
         AND external_id IS NOT NULL AND account_id IN (${sqlInList(accountIds)})`, accountIds)?.date || null;

// Find incomplete transactions (no external_id) matching the given amount, within a
// generous window anchored to the incoming transaction's own date — NOT "now", since
// during a backlogged catch-up sync "now" can be days removed from every transaction
// in the batch, not just delayed ones. Loosely cross-checks merchant name (an
// incomplete entry with no merchant set is treated as a wildcard) to offset the
// false-positive risk the wider window introduces. Spaces are stripped from both
// sides before comparing, since Plaid's raw merchant names often mash words together
// (e.g. "Wsferries") while a manually-typed name naturally has one (e.g. "WS Ferries")
// — without this, an otherwise-perfect amount/date match silently fails to link at
// all, with nothing logged, because the merchant check alone doesn't even try. The
// merchant check is skipped entirely when the incomplete entry is on the same account as
// the incoming transaction — same account + exact amount + nearby date is already strong
// evidence, and bank transfers in particular come through with no merchant_name and a raw
// description (e.g. "Deposit - Online Banking Transfer from ... SAV") that never contains
// whatever name was typed by hand (e.g. "Savings"). Returns every match, not just the best one — a same-amount collision (e.g. two blank-merchant
// manual entries) is ambiguous, and the caller should refuse to auto-link rather than
// silently guess.
const findIncompleteMatches = (amount, date, merchantName, accountId) =>
  all(`SELECT * FROM transactions
       WHERE external_id IS NULL AND is_removed = 0
       AND date >= date(?, '-45 days') AND date <= date(?, '+5 days')
       AND ABS(amount - ?) < 0.005
       AND (
         account_id = ?
         OR merchant IS NULL OR merchant = ''
         OR INSTR(REPLACE(LOWER(?), ' ', ''), REPLACE(LOWER(merchant), ' ', '')) > 0
         OR INSTR(REPLACE(LOWER(merchant), ' ', ''), REPLACE(LOWER(?), ' ', '')) > 0
       )
       ORDER BY date DESC`, [date, date, amount, accountId, merchantName, merchantName]);

// Link an incomplete transaction to the incoming provider transaction. Also restores
// is_pending from the incoming transaction — a prior unlink (see unlinkExternalId) always
// zeroes it, so without this a re-linked transaction would stay permanently invisible
// to findFuzzyPendingMatch even when the provider still considers it pending.
const linkIncompleteTransaction = (externalId, isPending, id) =>
  run(`UPDATE transactions SET external_id = ?, is_pending = ?, updated_at = datetime('now') WHERE id = ?`,
    [externalId, isPending, id]);

// Find a pending transaction that likely matches a posted one
// Matches on: same account, recent date, AND (exact amount OR similar merchant name)
const findFuzzyPendingMatch = (accountId, amount, date, merchantName) =>
  get(`SELECT * FROM transactions
       WHERE is_pending = 1 AND is_removed = 0 AND account_id = ?
       AND date >= date(?, '-5 days') AND date <= date(?, '+2 days')
       AND (ABS(amount - ?) < 0.005 OR INSTR(LOWER(?), LOWER(merchant)) > 0 OR INSTR(LOWER(merchant), LOWER(?)) > 0)
       ORDER BY ABS(amount - ?) ASC LIMIT 1`,
  [accountId, date, date, amount, merchantName, merchantName, amount]);

// Promote a pending transaction to posted: swap in the posted external id, update amount, mark
// not pending, and stash the old external id in external_pending_id (see note on
// updateTransactionFromPending above).
const promotePendingToPosted = (newExternalId, amount, id, previousExternalId, merchant) =>
  run(`UPDATE transactions SET external_id = ?, external_pending_id = ?, amount = ?, is_pending = 0,
       ${SYNC_MERCHANT}, updated_at = datetime('now') WHERE id = ?`,
  [newExternalId, previousExternalId, amount, merchant, merchant, id]);

// When the provider changes a transaction's amount (most often a pending charge posting with a
// tip added), carry the change into its split, but only when there's exactly one split and it
// still holds the old amount with no formula. Anything else (several splits, a formula, an
// amount the user typed) needs a person to decide, and Incomplete Transactions flags it.
// Returns true if the split was updated.
const syncSoleSplitAmount = (txnId, previousAmount, newAmount) => {
  if (previousAmount == null || Math.abs(previousAmount - newAmount) < 0.005) {
    return false;
  }

  return run(`UPDATE transaction_splits SET amount = ?, updated_at = datetime('now')
       WHERE transaction_id = ? AND amount_formula IS NULL AND ABS(amount - ?) < 0.005
         AND (SELECT COUNT(*) FROM transaction_splits WHERE transaction_id = ?) = 1`,
  [newAmount, txnId, previousAmount, txnId]).changes > 0;
};

// Strip external_id from a transaction (demotes to incomplete, preserves user data)
const unlinkExternalId = (id) =>
  run(`UPDATE transactions SET external_id = NULL, external_pending_id = NULL,
       is_pending = 0, updated_at = datetime('now') WHERE id = ?`, [id]);

// Transaction Splits
const createSplit = (txnId, categoryId, amount, notes, amountFormula = null) =>
  run('INSERT INTO transaction_splits (transaction_id, category_id, amount, notes, amount_formula) VALUES (?, ?, ?, ?, ?)',
    [txnId, categoryId, amount, notes, amountFormula]);
const getSplitsByTransaction = (txnId) =>
  all(`SELECT ts.*, c.name as category_name, c.color as category_color
       FROM transaction_splits ts LEFT JOIN categories c ON ts.category_id = c.id WHERE ts.transaction_id = ?`, [txnId]);
const deleteSplitsByTransaction = (txnId) => {
  run('DELETE FROM transaction_splits WHERE transaction_id = ?', [txnId]);
};

const deleteTransaction = (txnId) => {
  run('DELETE FROM transaction_splits WHERE transaction_id = ?', [txnId]);
  run('DELETE FROM merchant_rename_log WHERE transaction_id = ?', [txnId]);
  run('DELETE FROM merchant_category_log WHERE transaction_id = ?', [txnId]);
  // Clear any self-referencing FKs from OTHER transactions pointing at this one
  // (e.g. a linked counterpart), so deleting a linked manual transaction doesn't
  // also hit a foreign key violation.
  run('UPDATE transactions SET linked_transaction_id = NULL WHERE linked_transaction_id = ?', [txnId]);
  run('UPDATE transactions SET matched_manual_id = NULL WHERE matched_manual_id = ?', [txnId]);
  run('DELETE FROM transactions WHERE id = ?', [txnId]);
};

// Categories
const getAllCategories = () =>
  all('SELECT * FROM categories ORDER BY sort_order ASC');
const createCategory = (name, color, expr, resetOnNew, sortOrder) =>
  run('INSERT INTO categories (name, color, budgeted_amount_expression, reset_on_new_month, sort_order) VALUES (?, ?, ?, ?, ?)',
    [name, color, expr, resetOnNew, sortOrder]);
// resetOnNew/sortOrder may be null to leave the existing value untouched (e.g. when the
// client's edit form doesn't send them, so it doesn't clobber a value set elsewhere, like reordering)
const updateCategory = (name, color, expr, resetOnNew, sortOrder, id) => {
  run(`UPDATE categories SET name = ?, color = ?, budgeted_amount_expression = ?,
       reset_on_new_month = COALESCE(?, reset_on_new_month),
       sort_order = COALESCE(?, sort_order),
       updated_at = datetime('now') WHERE id = ?`,
    [name, color, expr, resetOnNew, sortOrder, id]);
};

const toggleCategoryHidden = (id, isHidden) => {
  run("UPDATE categories SET is_hidden = ?, updated_at = datetime('now') WHERE id = ?", [isHidden ? 1 : 0, id]);
};

// Count of non-removed transactions currently split into this category, used to decide
// whether deleting it needs the merge/disassociate flow or can happen outright.
const getCategoryTransactionCount = (id) =>
  get(`SELECT COUNT(DISTINCT ts.transaction_id) as count
       FROM transaction_splits ts JOIN transactions t ON t.id = ts.transaction_id
       WHERE ts.category_id = ? AND t.is_removed = 0`, [id]).count;

// Clear a category out of rules/templates/logs that aren't "transactions" but still hold an
// FK to it, so the category row itself can be deleted. Rules/templates just lose the
// reference (category_id is nullable there); the log is purely an internal signal so its
// rows for this category are no longer meaningful once the category is gone.
const clearCategoryReferences = (db, id) => {
  db.prepare('DELETE FROM merchant_category_log WHERE category_id = ?').run(id);
  db.prepare('UPDATE rules SET category_id = NULL WHERE category_id = ?').run(id);
  db.prepare('UPDATE record_templates SET category_id = NULL WHERE category_id = ?').run(id);
};

// Only safe to call once no transaction_splits reference this category (see the two
// functions below, which clear that out first via merge or disassociate).
const deleteCategory = (id) => {
  if (getCategoryTransactionCount(id) > 0) {
    throw new Error('Category still has associated transactions');
  }

  const db = getDb();
  const del = db.transaction(() => {
    clearCategoryReferences(db, id);
    db.prepare('DELETE FROM categories WHERE id = ?').run(id);
  });
  del();
};

// Reassign everything referencing `fromId` (splits, rules, templates, log) over to `toId`,
// then delete `fromId`.
const mergeCategory = (fromId, toId) => {
  const db = getDb();
  const merge = db.transaction(() => {
    db.prepare('UPDATE transaction_splits SET category_id = ? WHERE category_id = ?').run(toId, fromId);
    db.prepare('UPDATE rules SET category_id = ? WHERE category_id = ?').run(toId, fromId);
    db.prepare('UPDATE record_templates SET category_id = ? WHERE category_id = ?').run(toId, fromId);
    db.prepare('UPDATE merchant_category_log SET category_id = ? WHERE category_id = ?').run(toId, fromId);
    db.prepare('DELETE FROM categories WHERE id = ?').run(fromId);
  });
  merge();
};

// Strip this category off its transactions by nulling category_id on the affected splits
// (getIncompleteTransactions treats a null-category split the same as a transaction with no
// splits at all, so this surfaces them in Incomplete Transactions), then delete the category.
const disassociateCategory = (id) => {
  const db = getDb();
  const disassociate = db.transaction(() => {
    db.prepare("UPDATE transaction_splits SET category_id = NULL, updated_at = datetime('now') WHERE category_id = ?").run(id);
    clearCategoryReferences(db, id);
    db.prepare('DELETE FROM categories WHERE id = ?').run(id);
  });
  disassociate();
};

// Move category `id` to 1-indexed `position` among all categories, shifting others to make
// room. A position beyond the end of the list is clamped to the last slot.
const reorderCategory = (id, position) => {
  const db = getDb();
  const reorder = db.transaction(() => {
    const cats = db.prepare('SELECT id FROM categories ORDER BY sort_order ASC').all();
    const fromIndex = cats.findIndex(c => c.id === Number(id));
    if (fromIndex === -1) {
      return;
    }

    const [moved] = cats.splice(fromIndex, 1);
    const toIndex = Math.max(0, Math.min(position - 1, cats.length));
    cats.splice(toIndex, 0, moved);

    const update = db.prepare("UPDATE categories SET sort_order = ?, updated_at = datetime('now') WHERE id = ?");
    cats.forEach((c, i) => update.run(i, c.id));
  });
  reorder();
};

// Rules
const getAllRules = () =>
  all(`SELECT r.*, c.name as category_name FROM rules r LEFT JOIN categories c ON r.category_id = c.id
      ORDER BY r.created_at DESC`);
const createRule = (pattern, categoryId, notesTemplate, amountCondition, renameTo, isSplit, splitJson, isAutoCreated = false) =>
  run('INSERT INTO rules (pattern, category_id, notes_template, amount_condition, rename_to, is_split, split_json, is_auto_created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [pattern, categoryId, notesTemplate, amountCondition, renameTo, isSplit ? 1 : 0, splitJson, isAutoCreated ? 1 : 0]);
const updateRule = (id, pattern, categoryId, notesTemplate, amountCondition, renameTo, isSplit, splitJson) =>
  run('UPDATE rules SET pattern = ?, category_id = ?, notes_template = ?, amount_condition = ?, rename_to = ?, is_split = ?, split_json = ? WHERE id = ?',
    [pattern, categoryId, notesTemplate, amountCondition, renameTo, isSplit ? 1 : 0, splitJson, id]);
const deleteRule = (id) => run('DELETE FROM rules WHERE id = ?', [id]);
const toggleRuleDisabled = (id, isDisabled) => {
  run("UPDATE rules SET is_disabled = ?, updated_at = datetime('now') WHERE id = ?", [isDisabled ? 1 : 0, id]);
};

// Merchant rename tracking (for auto-rule creation from repeated manual renames)
const logMerchantRename = (transactionId, originalMerchant, newMerchant) =>
  run('INSERT INTO merchant_rename_log (transaction_id, original_merchant, new_merchant) VALUES (?, ?, ?)',
    [transactionId, originalMerchant, newMerchant]);
const getDistinctRenameOriginals = (newMerchant) =>
  all('SELECT DISTINCT original_merchant FROM merchant_rename_log WHERE new_merchant = ?', [newMerchant]).map(r => r.original_merchant);
const countRenameEvents = (newMerchant, originals) => {
  if (originals.length === 0) {
    return 0;
  }

  const placeholders = originals.map(() => '?').join(',');
  return all(`SELECT COUNT(*) as c FROM merchant_rename_log WHERE new_merchant = ? AND original_merchant IN (${placeholders})`,
    [newMerchant, ...originals])[0].c;
};

// Merchant categorization tracking (for auto-rule creation from repeated manual categorizations)
const logMerchantCategorization = (transactionId, merchant, categoryId) =>
  run('INSERT INTO merchant_category_log (transaction_id, merchant, category_id) VALUES (?, ?, ?)',
    [transactionId, merchant, categoryId]);
const getDistinctCategorizationMerchants = (categoryId) =>
  all('SELECT DISTINCT merchant FROM merchant_category_log WHERE category_id = ?', [categoryId]).map(r => r.merchant);
const countCategorizationEvents = (categoryId, merchants) => {
  if (merchants.length === 0) {
    return 0;
  }

  const placeholders = merchants.map(() => '?').join(',');
  return all(`SELECT COUNT(*) as c FROM merchant_category_log WHERE category_id = ? AND merchant IN (${placeholders})`,
    [categoryId, ...merchants])[0].c;
};

// Logs
const createLog = (level, action, detail) =>
  run('INSERT INTO logs (level, action, detail) VALUES (?, ?, ?)', [level, action, detail]);
const getRecentLogs = (limit) =>
  all('SELECT * FROM logs ORDER BY timestamp DESC LIMIT ?', [limit]);

// Webhook Payloads
const createWebhookPayload = (type, rawJson, direction = 'incoming', destination = null) =>
  run('INSERT INTO webhook_payloads (type, raw_json, direction, destination) VALUES (?, ?, ?, ?)', [type, rawJson, direction, destination]);
const getWebhookPayloads = (limit, direction = null) =>
  direction
    ? all('SELECT * FROM webhook_payloads WHERE direction = ? ORDER BY timestamp DESC LIMIT ?', [direction, limit])
    : all('SELECT * FROM webhook_payloads ORDER BY timestamp DESC LIMIT ?', [limit]);

// Notification Endpoints
const getAllEndpoints = () =>
  all('SELECT * FROM notification_endpoints');
const createEndpoint = (name, url, method, bodyTemplate, eventTypesJson) =>
  run('INSERT INTO notification_endpoints (name, url, method, body_template, event_types_json) VALUES (?, ?, ?, ?, ?)',
    [name, url, method, bodyTemplate, eventTypesJson]);

// Income Sources
const getAllIncome = () =>
  all('SELECT * FROM income_sources ORDER BY is_archived, id');
const createIncome = (name, type, amount, quantityPerPeriod, unitLabel, payPeriod, paydayWeekday, referencePayDate, adjustmentsJson) =>
  run(`INSERT INTO income_sources (name, type, amount, quantity_per_period, unit_label, pay_period, payday_weekday, reference_pay_date, adjustments_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [name, type, amount, quantityPerPeriod, unitLabel, payPeriod, paydayWeekday, referencePayDate, adjustmentsJson]);
const updateIncome = (id, name, type, amount, quantityPerPeriod, unitLabel, payPeriod, paydayWeekday, referencePayDate, adjustmentsJson) =>
  run(`UPDATE income_sources SET name = ?, type = ?, amount = ?, quantity_per_period = ?, unit_label = ?,
       pay_period = ?, payday_weekday = ?, reference_pay_date = ?, adjustments_json = ?, updated_at = datetime('now') WHERE id = ?`,
    [name, type, amount, quantityPerPeriod, unitLabel, payPeriod, paydayWeekday, referencePayDate, adjustmentsJson, id]);
const toggleIncomeArchived = (id, isArchived) =>
  run("UPDATE income_sources SET is_archived = ?, updated_at = datetime('now') WHERE id = ?", [isArchived ? 1 : 0, id]);
const deleteIncome = (id) =>
  run('DELETE FROM income_sources WHERE id = ?', [id]);

// Record Templates
const getAllTemplates = () =>
  all(`SELECT rt.*, c.name as category_name FROM record_templates rt
       LEFT JOIN categories c ON rt.category_id = c.id ORDER BY rt.name`);
const createTemplate = (name, merchant, notes, categoryId, accountId, amount) =>
  run('INSERT INTO record_templates (name, merchant, notes, category_id, account_id, amount) VALUES (?, ?, ?, ?, ?, ?)',
    [name, merchant, notes, categoryId, accountId, amount]);
const deleteTemplate = (id) =>
  run('DELETE FROM record_templates WHERE id = ?', [id]);
const updateTemplate = (id, name, merchant, notes, categoryId, accountId, amount) =>
  run('UPDATE record_templates SET name = ?, merchant = ?, notes = ?, category_id = ?, account_id = ?, amount = ? WHERE id = ?',
    [name, merchant, notes, categoryId, accountId, amount, id]);

// Planning Views
const getAllPlanningViews = () =>
  all('SELECT * FROM planning_views ORDER BY sort_order, id');
const createPlanningView = (type, name, configJson, sortOrder = 0) =>
  run('INSERT INTO planning_views (type, name, config_json, sort_order) VALUES (?, ?, ?, ?)',
    [type, name, configJson, sortOrder]);
const updatePlanningView = (id, name, configJson) =>
  run("UPDATE planning_views SET name = ?, config_json = ?, updated_at = datetime('now') WHERE id = ?",
    [name, configJson, id]);
const deletePlanningView = (id) =>
  run('DELETE FROM planning_views WHERE id = ?', [id]);

// Dashboard Tiles (Summary page)
const getAllDashboardTiles = () =>
  all('SELECT * FROM dashboard_tiles ORDER BY y, x, id');
const createDashboardTile = (type, configJson, x, y, w, h) =>
  run('INSERT INTO dashboard_tiles (type, config_json, x, y, w, h) VALUES (?, ?, ?, ?, ?, ?)',
    [type, configJson, x, y, w, h]);
const updateDashboardTileConfig = (id, configJson) =>
  run("UPDATE dashboard_tiles SET config_json = ?, updated_at = datetime('now') WHERE id = ?",
    [configJson, id]);
// One transaction so a batch of drag/resize moves either all land or none do - a partial
// write would otherwise leave some tiles snapped to their new spot and others stuck at the
// old one after a page refresh.
const updateDashboardTilesLayout = (tiles) => {
  const stmt = getDb().prepare("UPDATE dashboard_tiles SET x = ?, y = ?, w = ?, h = ?, updated_at = datetime('now') WHERE id = ?");
  const applyAll = getDb().transaction((rows) => {
    for (const t of rows) {
      stmt.run(t.x, t.y, t.w, t.h, t.id);
    }
  });
  applyAll(tiles);
};
const deleteDashboardTile = (id) =>
  run('DELETE FROM dashboard_tiles WHERE id = ?', [id]);

// Extensions
const getAllExtensions = () =>
  all("SELECT * FROM extensions WHERE status != 'missing' ORDER BY name COLLATE NOCASE");
const getExtensionBySlug = (slug) =>
  get('SELECT * FROM extensions WHERE slug = ?', [slug]);
const upsertExtension = (slug, name, version, folderPath, clientEntryPath, serverEntryPath, manifestJson) =>
  run(`INSERT INTO extensions (slug, name, version, folder_path, client_entry_path, server_entry_path, manifest_json, status, status_message)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', NULL)
       ON CONFLICT(slug) DO UPDATE SET
         name = excluded.name, version = excluded.version, folder_path = excluded.folder_path,
         client_entry_path = excluded.client_entry_path, server_entry_path = excluded.server_entry_path,
         manifest_json = excluded.manifest_json, status = 'ok', status_message = NULL,
         updated_at = datetime('now')`,
    [slug, name, version, folderPath, clientEntryPath, serverEntryPath, manifestJson]);
const setExtensionStatus = (slug, status, statusMessage) =>
  run("UPDATE extensions SET status = ?, status_message = ?, updated_at = datetime('now') WHERE slug = ?",
    [status, statusMessage, slug]);
const markExtensionsMissing = (slugsStillPresent) => {
  const placeholders = slugsStillPresent.length ? slugsStillPresent.map(() => '?').join(',') : "''";
  run(`UPDATE extensions SET status = 'missing', updated_at = datetime('now') WHERE slug NOT IN (${placeholders})`,
    slugsStillPresent);
};

// Extension Data (generic per-extension key/value store)
const getExtensionDataValue = (slug, key) =>
  get('SELECT value_json FROM extension_data WHERE extension_slug = ? AND key = ?', [slug, key]);
const setExtensionDataValue = (slug, key, valueJson) =>
  run(`INSERT INTO extension_data (extension_slug, key, value_json) VALUES (?, ?, ?)
       ON CONFLICT(extension_slug, key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`,
    [slug, key, valueJson]);

// App Settings
const getSettings = () => all('SELECT key, value FROM app_settings');
const getSetting = (key) => {
  const row = get('SELECT value FROM app_settings WHERE key = ?', [key]);
  return row ? row.value : null;
};

const setSetting = (key, value) =>
  run('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [key, value]);

module.exports = {
  initQueries, run, get, all,
  // Institutions
  createInstitution, getAllInstitutions, getInstitutionsByProvider, getInstitutionById, getInstitutionByExternalId,
  updateInstitutionSyncState, markInstitutionSynced, updateInstitutionStatus, deleteInstitution,
  getInstitutionsByConnectorCredential,
  // Connector credentials
  createConnectorCredential, getConnectorCredentialById, getConnectorCredentialsByProvider,
  updateConnectorCredentialSyncState, updateConnectorCredentialStatus, markConnectorCredentialSynced,
  deleteConnectorCredential,
  // Accounts
  createAccount, getAccountsByInstitution, getAllAccounts, getAccountByExternalId, updateAccountBalance,
  getAccountTransactionCount, removeAccounts,
  // Transactions
  createTransaction, getTransactionByExternalId, getTransactionByExternalPendingId,
  getTransactionsByDateRange, getHiddenTransactionsByDateRange, getTransactionRowsById,
  softRemoveTransaction, restoreTransaction,
  getIncompleteTransactions, getMoneyMovement, updateTransactionFromPending, updateTransactionProviderData,
  setTransactionPending, getLinkedTransactionsForAccounts, getOldestPendingDate,
  findIncompleteMatches, linkIncompleteTransaction, syncSoleSplitAmount,
  findFuzzyPendingMatch, promotePendingToPosted, unlinkExternalId,
  // Splits
  createSplit, getSplitsByTransaction, deleteSplitsByTransaction, deleteTransaction,
  // Categories
  getAllCategories, createCategory, updateCategory, toggleCategoryHidden, reorderCategory,
  getCategoryTransactionCount, deleteCategory, mergeCategory, disassociateCategory,
  // Rules
  getAllRules, createRule, updateRule, deleteRule, toggleRuleDisabled,
  logMerchantRename, getDistinctRenameOriginals, countRenameEvents,
  logMerchantCategorization, getDistinctCategorizationMerchants, countCategorizationEvents,
  // Logs
  createLog, getRecentLogs,
  // Webhooks
  createWebhookPayload, getWebhookPayloads,
  // Notifications
  getAllEndpoints, createEndpoint,
  // Income
  getAllIncome, createIncome, updateIncome, toggleIncomeArchived, deleteIncome,
  // Record Templates
  getAllTemplates, createTemplate, deleteTemplate, updateTemplate,
  // Planning Views
  getAllPlanningViews, createPlanningView, updatePlanningView, deletePlanningView,
  // Dashboard Tiles
  getAllDashboardTiles, createDashboardTile, updateDashboardTileConfig, updateDashboardTilesLayout, deleteDashboardTile,
  // Extensions
  getAllExtensions, getExtensionBySlug, upsertExtension, setExtensionStatus, markExtensionsMissing,
  getExtensionDataValue, setExtensionDataValue,
  // Settings
  getSettings, getSetting, setSetting,
};
