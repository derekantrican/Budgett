/**
 * Budgett Transaction Importer
 *
 * Imports transactions from the yearly "Transaction History" spreadsheet (.xlsx) or a .csv
 * into the Budgett database. Stop the server before a live import: this script writes to the
 * database directly.
 *
 * Usage: (run from the project root)
 *   node server/scripts/import-transactions.js <file.xlsx|file.csv> [options]
 *
 * Options:
 *   --dry-run                    Open the database read-only and print the full report
 *                                (what would be imported, skipped, or needs attention)
 *                                without writing anything.
 *   --db <path>                  Database to import into (default: database/budgett.db)
 *   --sheet <names>              Import only these monthly sheets, comma-separated
 *                                (e.g. "Jan,Feb,Mar"; xlsx only). Omit to import all of them.
 *   --snap-to-sheet-month        Snap transaction dates that fall after the end of their
 *                                sheet's month (e.g. a 5/4 transaction on the "Apr" sheet) to
 *                                the last day of that month, so it counts toward the sheet's
 *                                month instead of the following one.
 *   --create-missing-categories  Create categories named in the file that don't exist yet.
 *                                Without it, a live import refuses to run while any are missing.
 *   --include-possible-dupes     Also import rows that look like a transaction already in the
 *                                database (same account, same amount, date within a few days)
 *                                but don't share its Plaid ID. Skipped by default.
 *
 * A live import first backs the database up to database/backups/.
 *
 * Spreadsheet format (per monthly sheet): a header row containing
 *   Plaid Transaction ID(s) | Date | Where? | Notes | Category | Amount | Payment Method
 * (found wherever it is in the first 15 rows), with data rows below it. Rows sharing a Plaid
 * ID are one bank transaction split across categories: they become one transaction with one
 * split per row, and the transaction's amount is the sum of the rows.
 *
 * CSV format: a header row with columns
 *   external_id (or plaid_transaction_id), date, merchant, notes, category, amount, payment_method
 */

const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const Database = require('better-sqlite3');
const { evaluateMathExpression } = require('../helpers/mathExpression');

// --- Config ---
const DEFAULT_DB_PATH = path.resolve(__dirname, '..', '..', 'database', 'budgett.db');
const MONTH_SHEETS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'June', 'July', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Payment-method values that mean "the checking account" (a blank Payment Method also does)
const CHECKING_ALIASES = ['debit/bank account', 'debit', 'bank account', 'checking'];
// How far apart (in days) an existing transaction's date may be to count as a possible duplicate
const DUPE_WINDOW_DAYS = 5;

// --- Parse CLI args ---
const args = process.argv.slice(2);
const optionValue = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const valueArgs = new Set(['--db', '--sheet'].map(optionValue).filter(Boolean));
const filePath = args.find(a => !a.startsWith('--') && !valueArgs.has(a));
const dryRun = args.includes('--dry-run');
const dbPath = path.resolve(optionValue('--db') || DEFAULT_DB_PATH);
const sheetFilter = optionValue('--sheet');
const snapToSheetMonth = args.includes('--snap-to-sheet-month');
const createMissingCategories = args.includes('--create-missing-categories');
const includePossibleDupes = args.includes('--include-possible-dupes');

if (!filePath) {
  console.error('Usage: node server/scripts/import-transactions.js <file.xlsx|file.csv> [--dry-run] [--db <path>] [--sheet <name>] [--snap-to-sheet-month] [--create-missing-categories] [--include-possible-dupes]');
  process.exit(1);
}

if (!fs.existsSync(filePath)) {
  console.error(`File not found: ${filePath}`);
  process.exit(1);
}

if (!fs.existsSync(dbPath)) {
  console.error(`Database not found at ${dbPath}.`);
  process.exit(1);
}

// --- Helpers ---
const round2 = (n) => Math.round(n * 100) / 100;
const fmt = (n) => (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);

// Excel serial date (days since 1899-12-30) or an "M/D/YYYY" / ISO string → "YYYY-MM-DD".
// Done in UTC throughout so the machine's timezone can't shift the day.
function toIsoDate(value) {
  if (typeof value === 'number') {
    const ms = Date.UTC(1899, 11, 30) + Math.round(value) * 86400000;
    return new Date(ms).toISOString().split('T')[0];
  }
  if (typeof value === 'string') {
    const s = value.trim();
    let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
    if (m) {
      const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      return `${year}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    }
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m)
      return `${m[1]}-${m[2]}-${m[3]}`;
  }
  return null;
}

function parseAmount(val) {
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[$,\s]/g, '');
    if (!cleaned) return null;
    const num = parseFloat(cleaned);
    return isNaN(num) ? null : num;
  }
  return null;
}

const cleanText = (val) => {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return s || null;
};

const daysBetween = (a, b) => Math.abs(Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000;

// The Amount cell's formula, carried over to the split's amount_formula only when Budgett can
// evaluate it on its own (no cell references) and it still produces the cell's value.
function portableFormula(formula, value) {
  if (!formula) return null;
  const f = '=' + formula.replace(/^=/, '').trim();
  const evaluated = evaluateMathExpression(f);
  return evaluated !== null && Math.abs(evaluated - value) < 0.005 ? f : null;
}

// For a split "parent" formula like "=-146.92-G70-G71", the leading literal is the bank
// transaction's full total. Used only to cross-check the sum of the group's rows.
function parentFormulaTotal(formula) {
  if (!formula) return null;
  const m = formula.replace(/^=/, '').replace(/\s/g, '').match(/^(-?\d+(?:\.\d+)?)((?:[-+]\$?[A-Z]+\$?\d+)+)$/);
  return m ? parseFloat(m[1]) : null;
}

// --- Parse XLSX ---
const HEADER_FIELDS = {
  external_id: h => h.includes('plaid transaction id'),
  date: h => h === 'date',
  merchant: h => h.startsWith('where'),
  notes: h => h === 'notes',
  category: h => h === 'category',
  amount: h => h === 'amount',
  payment_method: h => h === 'payment method',
};

function findHeader(ws) {
  const range = XLSX.utils.decode_range(ws['!ref']);
  for (let r = range.s.r; r <= Math.min(range.e.r, range.s.r + 15); r++) {
    const cols = {};
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (!cell || cell.v === undefined) continue;
      const h = String(cell.v).trim().toLowerCase();
      for (const [field, matches] of Object.entries(HEADER_FIELDS)) {
        if (cols[field] === undefined && matches(h)) cols[field] = c;
      }
    }
    if (cols.external_id !== undefined && cols.date !== undefined && cols.amount !== undefined)
      return { headerRow: r, cols, lastRow: range.e.r };
  }
  return null;
}

// Snap dates that fall after the end of a sheet's month (e.g. a 5/4 transaction on the
// "Apr" sheet) to the last day of that month, so it counts toward the sheet's own month.
// The sheet's year is inferred from whichever rows already fall in the expected month.
function snapOverflowDates(rows, sheetName) {
  const expectedMonthIdx = MONTH_SHEETS.indexOf(sheetName);
  if (expectedMonthIdx === -1) return [];

  const yearCounts = {};
  for (const row of rows) {
    const d = new Date(row.date + 'T00:00:00Z');
    if (d.getUTCMonth() === expectedMonthIdx)
      yearCounts[d.getUTCFullYear()] = (yearCounts[d.getUTCFullYear()] || 0) + 1;
  }

  const years = Object.keys(yearCounts);
  if (years.length === 0) return []; // Can't infer the sheet's year, leave dates untouched

  const sheetYear = Number(years.reduce((a, b) => (yearCounts[a] >= yearCounts[b] ? a : b)));
  const endOfMonthIso = new Date(Date.UTC(sheetYear, expectedMonthIdx + 1, 0)).toISOString().split('T')[0];

  const snapped = [];
  for (const row of rows) {
    if (row.date > endOfMonthIso) {
      snapped.push({ ...row });
      row.date = endOfMonthIso;
    }
  }
  return snapped;
}

function parseXlsx(file, report) {
  const wb = XLSX.readFile(file, { cellFormula: true });
  const sheets = sheetFilter
    ? sheetFilter.split(',').map(s => s.trim()).filter(Boolean)
    : MONTH_SHEETS.filter(s => wb.SheetNames.includes(s));
  const rows = [];

  for (const sheetName of sheets) {
    const ws = wb.Sheets[sheetName];
    if (!ws) {
      report.warnings.push(`Sheet "${sheetName}" not found, skipped.`);
      continue;
    }

    const header = findHeader(ws);
    if (!header) {
      report.warnings.push(`No header row found in sheet "${sheetName}", skipped.`);
      continue;
    }

    const { headerRow, cols, lastRow } = header;
    const cellAt = (r, field) => (cols[field] === undefined ? undefined : ws[XLSX.utils.encode_cell({ r, c: cols[field] })]);
    const sheetRows = [];

    for (let r = headerRow + 1; r <= lastRow; r++) {
      const dateCell = cellAt(r, 'date');
      const amountCell = cellAt(r, 'amount');
      const idCell = cellAt(r, 'external_id');
      const merchantCell = cellAt(r, 'merchant');

      const hasDate = dateCell && dateCell.v !== undefined && dateCell.v !== '';
      const amount = amountCell ? parseAmount(amountCell.v) : null;
      if (!hasDate && amount === null) {
        if (cleanText(idCell?.v) || cleanText(merchantCell?.v))
          report.warnings.push(`${sheetName} row ${r + 1}: has an ID or merchant but no date or amount, skipped.`);
        continue;
      }

      const date = hasDate ? toIsoDate(dateCell.v) : null;
      if (!date || amount === null) {
        report.warnings.push(`${sheetName} row ${r + 1}: ${!date ? `unreadable date (${dateCell?.w ?? dateCell?.v})` : 'no amount'}, skipped.`);
        continue;
      }

      const formula = amountCell.f || null;
      sheetRows.push({
        external_id: cleanText(idCell?.v),
        date,
        merchant: cleanText(merchantCell?.v),
        notes: cleanText(cellAt(r, 'notes')?.v),
        category: cleanText(cellAt(r, 'category')?.v),
        amount: round2(amount),
        amount_formula: portableFormula(formula, amount),
        parent_total: parentFormulaTotal(formula),
        payment_method: cleanText(cellAt(r, 'payment_method')?.v),
        source: `${sheetName} row ${r + 1}`,
        sheet: sheetName,
      });
    }

    if (snapToSheetMonth) {
      for (const s of snapOverflowDates(sheetRows, sheetName))
        report.snapped.push(s);
    }

    rows.push(...sheetRows);
    report.perSheet.push(`${sheetName}: ${sheetRows.length} rows`);
  }

  return rows;
}

// --- Parse CSV ---
// Minimal RFC 4180 parser (handles quoted fields with commas, quotes, and newlines)
function parseCsvText(text) {
  const records = [];
  let field = '', record = [], inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    }
    else if (ch === '"') inQuotes = true;
    else if (ch === ',') { record.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      record.push(field); field = '';
      if (record.some(f => f.trim())) records.push(record);
      record = [];
    }
    else field += ch;
  }
  record.push(field);
  if (record.some(f => f.trim())) records.push(record);
  return records;
}

function parseCsv(file, report) {
  const records = parseCsvText(fs.readFileSync(file, 'utf-8'));
  if (records.length < 2) {
    console.error('CSV file is empty or has no data rows.');
    process.exit(1);
  }

  const headers = records[0].map(h => h.trim().toLowerCase().replace(/[^a-z_]/g, ''));
  const col = {
    external_id: headers.findIndex(h => h.includes('plaid') || h.includes('transaction_id') || h.includes('external_id')),
    date: headers.findIndex(h => h === 'date'),
    merchant: headers.findIndex(h => h.includes('merchant') || h.includes('where')),
    notes: headers.findIndex(h => h.includes('notes') || h.includes('memo')),
    category: headers.findIndex(h => h.includes('category')),
    amount: headers.findIndex(h => h.includes('amount')),
    payment_method: headers.findIndex(h => h.includes('payment') || h.includes('account')),
  };
  const get = (rec, field) => (col[field] >= 0 ? cleanText(rec[col[field]]) : null);

  const rows = [];
  for (let i = 1; i < records.length; i++) {
    const rec = records[i];
    const date = toIsoDate(get(rec, 'date'));
    const amount = parseAmount(get(rec, 'amount'));
    if (!date || amount === null) {
      report.warnings.push(`CSV line ${i + 1}: missing/unreadable date or amount, skipped.`);
      continue;
    }
    rows.push({
      external_id: get(rec, 'external_id'),
      date,
      merchant: get(rec, 'merchant'),
      notes: get(rec, 'notes'),
      category: get(rec, 'category'),
      amount: round2(amount),
      amount_formula: null,
      parent_total: null,
      payment_method: get(rec, 'payment_method'),
      source: `CSV line ${i + 1}`,
      sheet: null,
    });
  }
  report.perSheet.push(`CSV: ${rows.length} rows`);
  return rows;
}

// --- Build the import plan against the database ---
function buildPlan(db, rows, report) {
  // Accounts: match on name or display_name; a blank Payment Method or a checking alias
  // means the (single, non-deleted) checking account.
  const accounts = db.prepare('SELECT id, name, display_name, subtype, is_deleted FROM accounts').all();
  const accountByName = new Map();
  for (const a of accounts) {
    for (const n of [a.name, a.display_name]) {
      if (n && !accountByName.has(n.toLowerCase())) accountByName.set(n.toLowerCase(), a);
    }
  }
  const checkingAccounts = accounts.filter(a => !a.is_deleted && (a.subtype || '').toLowerCase() === 'checking');
  const checking = checkingAccounts.length === 1 ? checkingAccounts[0] : null;
  if (!checking)
    report.warnings.push(`Expected exactly one checking account for blank/"Debit/Bank Account" payment methods, found ${checkingAccounts.length}.`);

  const resolveAccount = (paymentMethod) => {
    const key = (paymentMethod || '').toLowerCase();
    if (!key || CHECKING_ALIASES.includes(key)) return checking;
    return accountByName.get(key) || null;
  };

  // Categories (case-insensitive)
  const categoryByName = new Map(db.prepare('SELECT id, name FROM categories').all().map(c => [c.name.toLowerCase(), c]));

  // Group rows into bank transactions: rows sharing a Plaid ID are one transaction's splits
  const groups = [];
  const byId = new Map();
  for (const row of rows) {
    if (row.external_id) {
      if (!byId.has(row.external_id)) {
        const g = { external_id: row.external_id, rows: [] };
        byId.set(row.external_id, g);
        groups.push(g);
      }
      byId.get(row.external_id).rows.push(row);
    }
    else {
      groups.push({ external_id: null, rows: [row] });
    }
  }

  const findByExternalId = db.prepare(`SELECT t.*, (SELECT COUNT(*) FROM transaction_splits s WHERE s.transaction_id = t.id AND s.category_id IS NOT NULL) AS categorized_splits
                                       FROM transactions t WHERE t.external_id = ?`);
  const findNearby = db.prepare(`SELECT t.id, t.date, t.merchant, t.amount, t.external_id, t.is_hidden FROM transactions t
                                 WHERE t.is_removed = 0 AND t.account_id = ? AND ABS(t.amount - ?) < 0.005
                                 AND t.date >= date(?, '-${DUPE_WINDOW_DAYS} days') AND t.date <= date(?, '+${DUPE_WINDOW_DAYS} days')`);
  const sheetIds = new Set(byId.keys());
  const claimedExisting = new Set(); // existing txn ids already matched to a sheet group

  const toImport = [];
  for (const g of groups) {
    const first = g.rows[0];
    const label = `${first.source} ${first.date} ${first.merchant || '(no merchant)'}`;
    const total = round2(g.rows.reduce((sum, r) => sum + r.amount, 0));
    g.total = total;
    g.date = first.date;
    g.merchant = first.merchant;

    // Sanity checks on split groups
    if (g.rows.length > 1) {
      const sheetsInGroup = new Set(g.rows.map(r => r.sheet));
      const datesInGroup = new Set(g.rows.map(r => r.date));
      const methods = new Set(g.rows.map(r => (r.payment_method || '').toLowerCase()));
      if (sheetsInGroup.size > 1) {
        report.blocked.push(`${g.external_id}: rows on more than one sheet (${g.rows.map(r => r.source).join(', ')}) — not imported, fix the sheet`);
        continue;
      }
      if (datesInGroup.size > 1)
        report.warnings.push(`${g.external_id}: split rows have different dates (${[...datesInGroup].join(', ')}); using ${g.date} (${label})`);
      if (methods.size > 1)
        report.warnings.push(`${g.external_id}: split rows have different payment methods; using "${first.payment_method || '(blank)'}" (${label})`);
      const parent = g.rows.find(r => r.parent_total !== null);
      if (parent && Math.abs(parent.parent_total - total) >= 0.005)
        report.warnings.push(`${g.external_id}: rows sum to ${fmt(total)} but the formula on ${parent.source} says the total is ${fmt(parent.parent_total)} (${label})`);
    }

    // Already in the database by Plaid ID
    if (g.external_id) {
      const existing = findByExternalId.get(g.external_id);
      if (existing) {
        claimedExisting.add(existing.id);
        report.existing.push(g);
        if (existing.categorized_splits === 0)
          report.existingNoSplits.push(`${label} ${fmt(total)} → existing #${existing.id} (${existing.date}, ${existing.merchant}, ${fmt(existing.amount)}${existing.is_hidden ? ', hidden' : ''})`);
        if (Math.abs(existing.amount - total) >= 0.005)
          report.warnings.push(`${g.external_id}: sheet total ${fmt(total)} differs from existing #${existing.id} amount ${fmt(existing.amount)} (${label})`);
        continue;
      }
    }

    // Resolve account
    const account = resolveAccount(first.payment_method);
    if (!account) {
      report.unmatchedAccounts.set(first.payment_method, (report.unmatchedAccounts.get(first.payment_method) || 0) + 1);
    }
    g.account = account;

    // Resolve categories
    for (const r of g.rows) {
      if (!r.category) {
        report.warnings.push(`${r.source}: no category — split will be uncategorized`);
        continue;
      }
      if (!categoryByName.has(r.category.toLowerCase()))
        report.unmatchedCategories.set(r.category, (report.unmatchedCategories.get(r.category) || 0) + 1);
    }

    // Possible duplicate: an existing transaction on the same account with the same amount and
    // a nearby date that isn't one of this file's Plaid IDs (e.g. synced under a different ID,
    // or a row without an ID that was already imported on a previous run)
    if (account) {
      // Check around both the (possibly snapped) date and the sheet's original date
      const dates = new Set([g.date]);
      const snappedFrom = report.snapped.find(s => s.source === first.source);
      if (snappedFrom) dates.add(snappedFrom.date);
      const candidates = new Map();
      for (const d of dates) {
        for (const c of findNearby.all(account.id, total, d, d)) {
          if (claimedExisting.has(c.id)) continue;
          if (c.external_id && sheetIds.has(c.external_id)) continue;
          candidates.set(c.id, c);
        }
      }
      if (candidates.size > 0) {
        const desc = [...candidates.values()].map(c => `#${c.id} ${c.date} ${c.merchant} ${fmt(c.amount)}${c.external_id ? '' : ' (no ID)'}${c.is_hidden ? ' (hidden)' : ''}`).join('; ');
        report.possibleDupes.push(`${label} ${fmt(total)} ~ ${desc}${includePossibleDupes ? ' — importing anyway' : ' — skipped'}`);
        if (!includePossibleDupes) {
          for (const id of candidates.keys()) claimedExisting.add(id);
          continue;
        }
      }
    }

    if (!g.external_id)
      report.noId.push(`${label} ${fmt(total)}`);
    toImport.push(g);
  }

  return { toImport, categoryByName };
}

function executePlan(db, plan) {
  const { toImport, categoryByName } = plan;
  const insertCategory = db.prepare('INSERT INTO categories (name, color, is_hidden) VALUES (?, ?, 0)');
  const insertTxn = db.prepare(`INSERT INTO transactions (external_id, account_id, date, merchant, amount, is_pending, is_removed)
                                VALUES (?, ?, ?, ?, ?, 0, 0)`);
  const insertSplit = db.prepare(`INSERT INTO transaction_splits (transaction_id, category_id, amount, notes, amount_formula)
                                  VALUES (?, ?, ?, ?, ?)`);
  const created = [];

  db.transaction(() => {
    for (const g of toImport) {
      for (const r of g.rows) {
        if (r.category && !categoryByName.has(r.category.toLowerCase())) {
          const id = insertCategory.run(r.category, '#888888').lastInsertRowid;
          categoryByName.set(r.category.toLowerCase(), { id, name: r.category });
          created.push(r.category);
        }
      }
      const txnId = insertTxn.run(g.external_id, g.account ? g.account.id : null, g.date, g.merchant, g.total).lastInsertRowid;
      for (const r of g.rows) {
        const categoryId = r.category ? categoryByName.get(r.category.toLowerCase()).id : null;
        insertSplit.run(txnId, categoryId, r.amount, r.notes, r.amount_formula);
      }
    }
  })();

  return created;
}

function printReport(report, plan) {
  const section = (title, items, limit = Infinity) => {
    if (!items.length) return;
    console.log(`\n${title} (${items.length}):`);
    for (const item of items.slice(0, limit)) console.log(`  - ${item}`);
    if (items.length > limit) console.log(`  ... and ${items.length - limit} more`);
  };

  console.log('\nParsed:');
  for (const s of report.perSheet) console.log(`  ${s}`);

  section('Snapped to end of sheet month', report.snapped.map(s => `${s.source} ${s.date} ${s.merchant} ${fmt(s.amount)}`));
  section('Blocked (needs a sheet fix)', report.blocked);
  section('Unmatched payment methods (account will be empty)', [...report.unmatchedAccounts].map(([k, n]) => `"${k}" (${n} txns)`));
  section(`Categories not in Budgett${createMissingCategories ? ' (will be created)' : ''}`, [...report.unmatchedCategories].map(([k, n]) => `"${k}" (${n} rows)`));
  section('Possible duplicates of existing transactions', report.possibleDupes);
  section('Already in Budgett by Plaid ID but with no categories there (left as-is)', report.existingNoSplits);
  section('Rows without a Plaid ID', report.noId);
  section('Warnings', report.warnings);

  const toImport = plan.toImport;
  const splitCount = toImport.reduce((n, g) => n + g.rows.length, 0);
  console.log(`\n${'─'.repeat(40)}`);
  console.log(`Already in Budgett (same Plaid ID): ${report.existing.length} txns`);
  console.log(`Possible duplicates skipped:        ${includePossibleDupes ? 0 : report.possibleDupes.length} txns`);
  console.log(`Blocked:                            ${report.blocked.length} txns`);
  console.log(`To import:                          ${toImport.length} txns (${splitCount} splits)`);
}

// --- Main ---
async function main() {
  const ext = path.extname(filePath).toLowerCase();

  console.log(`\nBudgett Transaction Importer`);
  console.log(`${'─'.repeat(40)}`);
  console.log(`File: ${filePath}`);
  console.log(`DB:   ${dbPath}`);
  console.log(`Mode: ${dryRun ? 'DRY RUN (no changes)' : 'LIVE IMPORT'}`);

  const report = {
    perSheet: [], snapped: [], warnings: [], blocked: [], existing: [], existingNoSplits: [],
    possibleDupes: [], noId: [], unmatchedAccounts: new Map(), unmatchedCategories: new Map(),
  };

  let rows;
  if (ext === '.xlsx' || ext === '.xls') rows = parseXlsx(filePath, report);
  else if (ext === '.csv') rows = parseCsv(filePath, report);
  else {
    console.error(`Unsupported file type: ${ext}. Use .xlsx or .csv`);
    process.exit(1);
  }

  const db = new Database(dbPath, { readonly: dryRun, fileMustExist: true });
  db.pragma('foreign_keys = ON');

  const plan = buildPlan(db, rows, report);
  printReport(report, plan);

  if (dryRun) {
    console.log('\n[DRY RUN] No changes written to database.');
    db.close();
    return;
  }

  if (report.unmatchedCategories.size > 0 && !createMissingCategories) {
    console.error('\nRefusing to import: some categories don\'t exist in Budgett. Create them in Budgett first, or re-run with --create-missing-categories.');
    db.close();
    process.exit(1);
  }

  const backupDir = path.join(path.dirname(dbPath), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `budgett.pre-import.${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
  await db.backup(backupPath);
  console.log(`\nBacked up database to ${backupPath}`);

  const created = executePlan(db, plan);
  if (created.length) console.log(`Created categories: ${created.join(', ')}`);
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  console.log(`Imported ${plan.toImport.length} transactions.\nDone!`);
}

main().catch(err => {
  console.error('Import failed:', err);
  process.exit(1);
});
