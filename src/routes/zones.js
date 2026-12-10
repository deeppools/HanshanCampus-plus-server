'use strict';
const express = require('express');
const db = require('../db/index');
const { ok } = require('../middleware/resp');

const router = express.Router();

// GET /api/zones → [{id,key,name,post_count}]
router.get('/', (_req, res, next) => {
  try {
    const rows = db
      .prepare(
        `SELECT z.id, z.key, z.name, z.sort,
                (SELECT COUNT(*) FROM posts p WHERE p.zone_id = z.id AND p.is_deleted = 0) AS post_count
         FROM zones z ORDER BY z.sort ASC, z.id ASC`
      )
      .all();
    ok(res, rows);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
