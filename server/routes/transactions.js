const router = require('express').Router();
const { getTransactionsByDateRange, createTransaction, getTransactionByExternalId,
  getTransactionByExternalPendingId, createSplit, getSplitsByTransaction, deleteSplitsByTransaction,
  getIncompleteTransactions } = require('../db/queries');

// GET /api/transactions?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD
router.get('/', (req, res) => {
  const { start_date, end_date } = req.query;

  if (!start_date || !end_date) {
    return res.status(400).json({ error: 'start_date and end_date required' });
  }

  const rows = getTransactionsByDateRange(start_date, end_date);

  // Group splits by transaction
  const transactionsMap = new Map();
  for (const row of rows) {
    if (!transactionsMap.has(row.id)) {
      transactionsMap.set(row.id, {
        ...row,
        splits: [],
      });
    }

    if (row.split_amount !== null) {
      transactionsMap.get(row.id).splits.push({
        category_id: row.category_id || null,
        category_name: row.category_name || null,
        amount: row.split_amount,
        amount_formula: row.split_amount_formula || null,
        notes: row.split_notes,
      });
    }
  }

  res.json(Array.from(transactionsMap.values()));
});

// GET /api/transactions/search?query=...
router.get('/search', (req, res) => {
  const { query } = req.query;
  if (!query) {
    return res.status(400).json({ error: 'query parameter required' });
  }

  const { all } = require('../db/queries');
  const rows = all(
    `SELECT t.*, COALESCE(a.display_name, a.name) as account_name, ts.category_id, ts.notes as split_notes, ts.amount as split_amount, ts.amount_formula as split_amount_formula, c.name as category_name
     FROM transactions t LEFT JOIN accounts a ON t.account_id = a.id
     LEFT JOIN transaction_splits ts ON t.id = ts.transaction_id
     LEFT JOIN categories c ON ts.category_id = c.id
     WHERE t.is_removed = 0 AND t.is_hidden = 0
     AND (a.hide_from_transactions = 0 OR a.hide_from_transactions IS NULL)
     AND (t.merchant LIKE ? OR EXISTS (
       SELECT 1 FROM transaction_splits ts2 WHERE ts2.transaction_id = t.id AND ts2.notes LIKE ?
     ))
     ORDER BY t.date DESC LIMIT 500`,
    [`%${query}%`, `%${query}%`]
  );

  // Group splits by transaction
  const transactionsMap = new Map();
  for (const row of rows) {
    if (!transactionsMap.has(row.id)) {
      transactionsMap.set(row.id, { ...row, splits: [] });
    }

    if (row.split_amount !== null) {
      transactionsMap.get(row.id).splits.push({
        category_id: row.category_id || null,
        category_name: row.category_name || null,
        amount: row.split_amount,
        amount_formula: row.split_amount_formula || null,
        notes: row.split_notes,
      });
    }
  }

  res.json(Array.from(transactionsMap.values()));
});

// GET /api/transactions/incomplete
router.get('/incomplete', (req, res) => {
  const rows = getIncompleteTransactions();
  res.json(rows);
});

// GET /api/transactions/hidden?start_date=...&end_date=...
router.get('/hidden', (req, res) => {
  const { start_date, end_date } = req.query;
  if (!start_date || !end_date) {
    return res.status(400).json({ error: 'start_date and end_date required' });
  }

  const { getHiddenTransactionsByDateRange } = require('../db/queries');
  const rows = getHiddenTransactionsByDateRange(start_date, end_date);

  const transactionsMap = new Map();
  for (const row of rows) {
    if (!transactionsMap.has(row.id)) {
      transactionsMap.set(row.id, { ...row, splits: [] });
    }

    if (row.split_amount !== null) {
      transactionsMap.get(row.id).splits.push({
        category_id: row.category_id || null,
        category_name: row.category_name || null,
        amount: row.split_amount,
        amount_formula: row.split_amount_formula || null,
        notes: row.split_notes,
      });
    }
  }

  res.json(Array.from(transactionsMap.values()));
});

// Resolve an external (provider) id to its transaction, including a pending id that has since
// been promoted to posted (the row's external_id now holds the posted id, and the original
// pending id lives on in external_pending_id). Record links sent for a pending transaction
// carry the pending id, so they must still resolve after promotion.
function findByExternalOrPendingId(externalId) {
  return getTransactionByExternalId(externalId) || getTransactionByExternalPendingId(externalId);
}

// GET /api/transactions/by-external-id/:externalId
router.get('/by-external-id/:externalId', (req, res) => {
  const txn = findByExternalOrPendingId(req.params.externalId);
  if (!txn) {
    return res.status(404).json({ error: 'Transaction not found' });
  }

  const splits = getSplitsByTransaction(txn.id);
  res.json({ ...txn, splits });
});

// GET /api/transactions/:id
router.get('/:id', (req, res) => {
  const { getTransactionRowsById } = require('../db/queries');
  const rows = getTransactionRowsById(req.params.id);
  if (rows.length === 0) {
    return res.status(404).json({ error: 'Transaction not found' });
  }

  const txn = { ...rows[0], splits: [] };
  for (const row of rows) {
    if (row.split_amount !== null) {
      txn.splits.push({
        category_id: row.category_id || null,
        category_name: row.category_name || null,
        amount: row.split_amount,
        amount_formula: row.split_amount_formula || null,
        notes: row.split_notes,
      });
    }
  }

  res.json(txn);
});

// POST /api/transactions (manual transaction entry)
router.post('/', (req, res) => {
  const { date, merchant, amount, account_id, external_id, splits } = req.body;

  if (!date || amount === undefined) {
    return res.status(400).json({ error: 'date and amount required' });
  }

  if (external_id) {
    const existing = findByExternalOrPendingId(external_id);
    if (existing) {
      return res.status(409).json({ error: `Transaction with external id ${external_id} already exists (#${existing.id})` });
    }
  }

  const result = createTransaction(
    external_id || null, null, account_id || null, date, merchant || null, amount, 0, null, null
  );

  const txnId = result.lastInsertRowid;

  if (splits && splits.length > 0) {
    for (const split of splits) {
      createSplit(txnId, split.category_id || null, split.amount, split.notes || null, split.amount_formula || null);
    }
  }

  res.status(201).json({ id: txnId });
});

// PUT /api/transactions/merge-and-link-external
// Merges multiple sibling transactions into one, preserving splits, and links an external (provider) id
router.put('/merge-and-link-external', (req, res) => {
  const { transaction_ids, external_id } = req.body;
  if (!transaction_ids || transaction_ids.length < 2 || !external_id) {
    return res.status(400).json({ error: 'transaction_ids (array, >=2) and external_id required' });
  }

  const { run, get: getOne, all: allFn } = require('../db/queries');

  // Use the first transaction as the primary
  const primaryId = transaction_ids[0];
  const otherIds = transaction_ids.slice(1);

  // Calculate total amount
  const txns = transaction_ids.map(tid => getOne('SELECT * FROM transactions WHERE id = ?', [tid])).filter(Boolean);
  // Round to cents - summing floats leaves artifacts like -22.740000000000002
  const totalAmount = Math.round(txns.reduce((sum, t) => sum + t.amount, 0) * 100) / 100;

  // Move splits from other transactions to the primary
  for (const otherId of otherIds) {
    const splits = allFn('SELECT * FROM transaction_splits WHERE transaction_id = ?', [otherId]);
    if (splits.length > 0) {
      for (const s of splits) {
        run('UPDATE transaction_splits SET transaction_id = ? WHERE id = ?', [primaryId, s.id]);
      }
    }
    else {
      // If the other transaction has no split row, create one from its amount/notes
      const otherTxn = getOne('SELECT * FROM transactions WHERE id = ?', [otherId]);
      if (otherTxn) {
        createSplit(primaryId, null, otherTxn.amount, otherTxn.notes);
      }
    }

    // Soft-delete the merged transaction
    run("UPDATE transactions SET is_removed = 1, updated_at = datetime('now') WHERE id = ?", [otherId]);
  }

  // If the primary also has no splits, create one from its original amount/notes
  const primarySplits = allFn('SELECT * FROM transaction_splits WHERE transaction_id = ?', [primaryId]);
  if (primarySplits.length === 0) {
    const primary = getOne('SELECT * FROM transactions WHERE id = ?', [primaryId]);
    if (primary) {
      createSplit(primaryId, null, primary.amount, primary.notes);
    }
  }

  // Update primary with total amount and external id
  run(
    "UPDATE transactions SET amount = ?, external_id = ?, updated_at = datetime('now') WHERE id = ?",
    [totalAmount, external_id, primaryId]
  );

  res.json({ success: true, primary_id: primaryId });
});

// PUT /api/transactions/:id/splits
router.put('/:id/splits', (req, res) => {
  const { id } = req.params;
  const { splits } = req.body;

  if (!splits || !Array.isArray(splits)) {
    return res.status(400).json({ error: 'splits array required' });
  }

  deleteSplitsByTransaction(id);
  for (const split of splits) {
    createSplit(id, split.category_id || null, split.amount, split.notes || null, split.amount_formula || null);
  }

  const updated = getSplitsByTransaction(id);

  // Only track categorization for single-category transactions — a split transaction's
  // categories are per-split by definition, so there's no one merchant->category signal.
  const autoRulesCreated = [];
  if (splits.length === 1 && splits[0].category_id) {
    const { get: getOne } = require('../db/queries');
    const { recordMerchantCategorization } = require('../helpers/autoRules');
    const txn = getOne('SELECT merchant FROM transactions WHERE id = ?', [id]);
    const category = getOne('SELECT name FROM categories WHERE id = ?', [splits[0].category_id]);
    if (txn?.merchant) {
      const result = recordMerchantCategorization(id, txn.merchant, splits[0].category_id, category?.name);
      if (result) {
        autoRulesCreated.push(result);
      }
    }
  }

  res.json({ splits: updated, auto_rules_created: autoRulesCreated });
});

// PUT /api/transactions/:id (update transaction fields + optionally assign category)
router.put('/:id', (req, res) => {
  const { id } = req.params;
  // match_split_amount: set the transaction's only split to the transaction amount (used by
  // Incomplete Transactions to fix splits left stale when a pending charge posted for a
  // different amount). Ignored when the transaction has more than one split.
  const { merchant, notes, account_id, category_id, date, is_hidden, match_split_amount } = req.body;
  const { run, createSplit, get: getOne } = require('../db/queries');

  const previousMerchant = merchant !== undefined ? getOne('SELECT merchant FROM transactions WHERE id = ?', [id])?.merchant : null;

  // Update transaction fields
  const updates = [];
  const params = [];
  if (merchant !== undefined) {
    updates.push('merchant = ?'); params.push(merchant || null);
  }

  if (date !== undefined) {
    updates.push('date = ?'); params.push(date || null);
  }

  if (account_id !== undefined) {
    updates.push('account_id = ?'); params.push(account_id || null);
  }

  if (is_hidden !== undefined) {
    updates.push('is_hidden = ?'); params.push(is_hidden ? 1 : 0);
  }
  
  if (updates.length > 0) {
    updates.push("updated_at = datetime('now')");
    params.push(id);
    run(`UPDATE transactions SET ${updates.join(', ')} WHERE id = ?`, params);
  }

  // If category_id or notes provided and no splits exist, create one
  if (category_id !== undefined || notes !== undefined) {
    const { all: allFn } = require('../db/queries');
    const existing = allFn('SELECT id FROM transaction_splits WHERE transaction_id = ?', [id]);
    if (existing.length === 0) {
      const txn = allFn('SELECT amount FROM transactions WHERE id = ?', [id]);
      if (txn.length > 0) {
        createSplit(id, category_id || null, txn[0].amount, notes || null);
      }
    }
    else {
      // Update the first split
      const splitUpdates = [];
      const splitParams = [];
      if (category_id !== undefined) {
        splitUpdates.push('category_id = ?'); splitParams.push(category_id || null);
      }

      if (notes !== undefined) {
        splitUpdates.push('notes = ?'); splitParams.push(notes || null);
      }

      if (splitUpdates.length > 0) {
        splitParams.push(existing[0].id);
        run(`UPDATE transaction_splits SET ${splitUpdates.join(', ')} WHERE id = ?`, splitParams);
      }
    }
  }

  if (match_split_amount) {
    const { all: allFn } = require('../db/queries');
    const splits = allFn('SELECT id FROM transaction_splits WHERE transaction_id = ?', [id]);
    if (splits.length === 1) {
      run(`UPDATE transaction_splits SET amount = (SELECT amount FROM transactions WHERE id = ?),
           amount_formula = NULL, updated_at = datetime('now') WHERE id = ?`, [id, splits[0].id]);
    }
  }

  const autoRulesCreated = [];
  if (merchant !== undefined && previousMerchant) {
    const { recordMerchantRename } = require('../helpers/autoRules');
    const result = recordMerchantRename(id, previousMerchant, merchant);
    if (result) {
      autoRulesCreated.push(result);
    }
  }

  if (category_id !== undefined && category_id) {
    const { recordMerchantCategorization } = require('../helpers/autoRules');
    const currentTxn = getOne('SELECT merchant FROM transactions WHERE id = ?', [id]);
    const category = getOne('SELECT name FROM categories WHERE id = ?', [category_id]);
    if (currentTxn?.merchant) {
      const result = recordMerchantCategorization(id, currentTxn.merchant, category_id, category?.name);
      if (result) {
        autoRulesCreated.push(result);
      }
    }
  }

  res.json({ success: true, auto_rules_created: autoRulesCreated });
});

// GET /api/transactions/:id/external-candidates
// Ask the account's connector for transactions near the date of an incomplete transaction
router.get('/:id/external-candidates', async (req, res) => {
  const { id } = req.params;
  const { amount_override, start_date, end_date } = req.query;
  const { get: getOne, all: allFn, getInstitutionById } = require('../db/queries');
  const { getConnectorFor } = require('../connectors');

  const txn = getOne('SELECT t.*, a.external_id as account_external_id, a.institution_id FROM transactions t LEFT JOIN accounts a ON t.account_id = a.id WHERE t.id = ?', [id]);
  if (!txn) {
    return res.status(404).json({ error: 'Transaction not found' });
  }

  if (!txn.account_external_id) {
    return res.status(400).json({ error: 'Transaction has no linked bank account' });
  }

  const institution = getInstitutionById(txn.institution_id);
  if (!institution) {
    return res.status(400).json({ error: 'No institution found for this account' });
  }

  const connector = getConnectorFor(institution);
  if (!connector.capabilities.candidateSearch) {
    return res.status(400).json({ error: `${connector.displayName} doesn't support searching for matches` });
  }

  // Use provided date range or default +-7 day window
  const fmtDate = (d) => d.toISOString().split('T')[0];
  let startDateStr, endDateStr;
  if (start_date && end_date) {
    startDateStr = start_date;
    endDateStr = end_date;
  }
  else {
    const date = new Date(txn.date + 'T12:00:00');
    const sd = new Date(date); sd.setDate(date.getDate() - 7);
    const ed = new Date(date); ed.setDate(date.getDate() + 7);
    startDateStr = fmtDate(sd);
    endDateStr = fmtDate(ed);
  }

  try {
    const remoteTxns = await connector.searchTransactions(institution, txn.account_external_id, startDateStr, endDateStr);

    // Check which external ids are already claimed in our DB
    const claimedIds = new Set(
      allFn('SELECT external_id FROM transactions WHERE external_id IS NOT NULL')
        .map(r => r.external_id)
    );

    // Score candidates (amounts are already in Budgett's sign convention)
    const matchAmount = amount_override !== undefined ? parseFloat(amount_override) : txn.amount;
    const txnDate = new Date(txn.date + 'T12:00:00');
    const candidates = remoteTxns.map(pt => {
      let score = 0;
      if (Math.abs(pt.amount - matchAmount) < 0.01) {
        score += 100;
      }
      else if (Math.abs(pt.amount - matchAmount) < 1.00) {
        score += 50;
      }

      // Date match
      if (pt.date === txn.date) {
        score += 30;
      }
      else {
        const dayDiff = Math.abs((new Date(pt.date) - txnDate) / 86400000);
        if (dayDiff <= 1) {
          score += 20;
        }
        else if (dayDiff <= 3) {
          score += 10;
        }
      }

      // Fuzzy merchant match
      if (txn.merchant && pt.description) {
        const a = txn.merchant.toLowerCase();
        const b = pt.description.toLowerCase();
        if (a === b) {
          score += 40;
        }
        else if (b.includes(a) || a.includes(b)) {
          score += 25;
        }
        else {
          const words = a.split(/\s+/);
          const matchedWords = words.filter(w => b.includes(w));
          if (matchedWords.length > 0) {
            score += Math.min(15, matchedWords.length * 5);
          }
        }
      }

      return {
        external_id: pt.externalId,
        name: pt.description,
        merchant_name: pt.merchantName,
        amount: pt.amount,
        date: pt.date,
        category: pt.providerCategory,
        is_claimed: claimedIds.has(pt.externalId),
        score,
      };
    });

    // Sort by score descending, unclaimed first
    candidates.sort((a, b) => {
      if (a.is_claimed !== b.is_claimed) {
        return a.is_claimed ? 1 : -1;
      }

      return b.score - a.score;
    });

    res.json({ transaction: { id: txn.id, date: txn.date, merchant: txn.merchant, amount: matchAmount }, candidates });
  }
  catch (err) {
    const logger = require('../helpers/logger');
    logger.error('external_candidates_failed', connector.classifyError(err).message);
    res.status(500).json({ error: `Failed to fetch ${connector.displayName} transactions` });
  }
});

// PUT /api/transactions/:id/link-external
router.put('/:id/link-external', (req, res) => {
  const { id } = req.params;
  const { external_id } = req.body;
  if (!external_id) {
    return res.status(400).json({ error: 'external_id required' });
  }

  const { run } = require('../db/queries');
  run("UPDATE transactions SET external_id = ?, updated_at = datetime('now') WHERE id = ?", [external_id, id]);
  res.json({ success: true });
});

// DELETE /api/transactions/:id - only allowed for transactions not linked to a bank
router.delete('/:id', (req, res) => {
  const { id } = req.params;
  const { get, deleteTransaction } = require('../db/queries');
  const txn = get('SELECT external_id FROM transactions WHERE id = ?', [id]);

  if (!txn) {
    return res.status(404).json({ error: 'Transaction not found' });
  }

  if (txn.external_id) {
    return res.status(400).json({ error: 'Cannot delete a transaction linked to a bank' });
  }

  deleteTransaction(id);
  res.json({ success: true });
});

// GET /api/transactions/:id/counterpart-candidates
router.get('/:id/counterpart-candidates', (req, res) => {
  const { id } = req.params;
  const { get, all } = require('../db/queries');

  const txn = get('SELECT * FROM transactions WHERE id = ?', [id]);
  if (!txn) {
    return res.status(404).json({ error: 'Transaction not found' });
  }

  const oppositeAmount = -txn.amount;
  // Find transactions with opposite amount within 7 days
  const candidates = all(
    `SELECT t.*, COALESCE(a.display_name, a.name) as account_name
     FROM transactions t LEFT JOIN accounts a ON t.account_id = a.id
     WHERE t.id != ? AND t.is_removed = 0 AND t.linked_transaction_id IS NULL
     AND t.amount = ?
     AND t.date BETWEEN date(?, '-7 days') AND date(?, '+7 days')
     ORDER BY ABS(julianday(t.date) - julianday(?)) ASC
     LIMIT 20`,
    [id, oppositeAmount, txn.date, txn.date, txn.date]
  );

  res.json(candidates);
});

// POST /api/transactions/:id/link-counterpart
router.post('/:id/link-counterpart', (req, res) => {
  const { id } = req.params;
  const { counterpart_id, hide_self, hide_counterpart } = req.body; // all links are transfers
  const { get, run } = require('../db/queries');

  if (!counterpart_id) {
    return res.status(400).json({ error: 'counterpart_id required' });
  }

  const txn = get('SELECT * FROM transactions WHERE id = ?', [id]);
  const counterpart = get('SELECT * FROM transactions WHERE id = ?', [counterpart_id]);
  if (!txn || !counterpart) {
    return res.status(404).json({ error: 'Transaction not found' });
  }

  run(`UPDATE transactions SET linked_transaction_id = ?, is_auth = 0, is_transfer = 1, is_hidden = ?, updated_at = datetime('now') WHERE id = ?`,
    [counterpart_id, hide_self ? 1 : 0, id]);
  run(`UPDATE transactions SET linked_transaction_id = ?, is_auth = 0, is_transfer = 1, is_hidden = ?, updated_at = datetime('now') WHERE id = ?`,
    [id, hide_counterpart ? 1 : 0, counterpart_id]);

  res.json({ success: true });
});

// POST /api/transactions/:id/unlink-counterpart
router.post('/:id/unlink-counterpart', (req, res) => {
  const { get, run } = require('../db/queries');
  const { id } = req.params;

  const txn = get('SELECT linked_transaction_id FROM transactions WHERE id = ?', [id]);
  if (!txn) {
    return res.status(404).json({ error: 'Transaction not found' });
  }

  if (txn.linked_transaction_id) {
    run(`UPDATE transactions SET linked_transaction_id = NULL, is_auth = 0, is_transfer = 0, is_hidden = 0, updated_at = datetime('now') WHERE id = ?`,
      [txn.linked_transaction_id]);
  }

  run(`UPDATE transactions SET linked_transaction_id = NULL, is_auth = 0, is_transfer = 0, is_hidden = 0, updated_at = datetime('now') WHERE id = ?`, [id]);

  res.json({ success: true });
});

module.exports = router;
