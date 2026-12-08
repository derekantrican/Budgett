const router = require('express').Router();
const { getSettings, setSetting } = require('../db/queries');

// GET /api/settings
router.get('/', (req, res) => {
  const rows = getSettings();
  const settings = {};
  for (const row of rows) {
    settings[row.key] = row.value;
  }

  // Read-only: the BASE_URL env var, so the Settings page can show what's in effect when the
  // Base URL setting is empty (see helpers/baseUrl.js). Not stored, and PUT never writes it.
  if (process.env.BASE_URL) {
    settings.env_base_url = process.env.BASE_URL.replace(/\/+$/, '');
  }

  res.json(settings);
});

// PUT /api/settings
router.put('/', (req, res) => {
  const updates = req.body;
  for (const [key, value] of Object.entries(updates)) {
    if (key === 'env_base_url') {
      continue;
    }

    setSetting(key, String(value));
  }

  res.json({ success: true });
});

module.exports = router;
