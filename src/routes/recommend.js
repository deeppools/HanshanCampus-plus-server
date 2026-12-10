// C5 轻量个性推荐（规则式、无状态计算，挂 /api/recommend）
// 兴趣画像=三条既有行为流的规则加权（零新表、零新依赖、无定位维度——LBS 由高德 URI 承载的既定取舍）：
//   点赞帖子 → 帖子分区 +3/帖；本人发帖 → 分区 +2/帖；本人发布交易 → 品类 +2/单
// 产出：posts=兴趣分区并集内高热帖 top6（非本人；热度=like_count*3+view_count，与热榜 like×3 语汇同族，
//       并列取新）＋不足额以最新帖补位；listings=兴趣品类在售 listing top4（非本人，按最新）＋不足额补位。
// 无任何行为数据 → 整体回落最新帖/最新在售（数据空集时由前端回落隐藏）。
// 序列化与既有列表出口同源：posts=sanitizePost（带 author 摘要）、listings=sanitizeTradeListItem。
'use strict';
const express = require('express');
const db = require('../db/index');
const { ok } = require('../middleware/resp');
const { auth } = require('../middleware/auth');
const { sanitizePost, sanitizeTradeListItem } = require('../utils/sanitize');

const router = express.Router();

const RECO_POST_LIMIT = 6;
const RECO_LISTING_LIMIT = 4;

const POST_SELECT = `
  SELECT p.*, u.nickname AS author_nickname, u.avatar AS author_avatar
  FROM posts p JOIN users u ON u.id = p.author_id
  WHERE p.is_deleted = 0`;

// 在售 listing 全量查询（照 trade LISTING_SELECT 形；推荐只取 active，无意向关联，故无需 LEFT JOIN 意向）
const LISTING_SELECT = `
  SELECT l.*, loc.name AS meetup_name,
         pu.nickname AS publisher_nickname, pu.avatar AS publisher_avatar
  FROM trade_listings l
  JOIN trade_locations loc ON loc.id = l.meetup_location_id
  JOIN users pu ON pu.id = l.publisher_id
  WHERE l.status = 'active'`;

// GET /api/recommend（登录态）
router.get('/', auth, (req, res, next) => {
  try {
    const uid = req.user.uid;

    // 1) 兴趣画像：三条行为流各自聚合（GROUP BY 一次取回，权重按规则累加）
    const zoneWeights = Object.create(null); // zone_id -> 权重
    const catWeights = Object.create(null);  // category -> 权重
    for (const r of db.prepare(`
      SELECT p.zone_id AS k, COUNT(*) AS n
      FROM likes l JOIN posts p ON p.id = l.post_id
      WHERE l.user_id = ? AND p.is_deleted = 0
      GROUP BY p.zone_id
    `).all(uid)) {
      zoneWeights[r.k] = (zoneWeights[r.k] || 0) + r.n * 3; // 点赞分区 +3/帖
    }
    for (const r of db.prepare(`
      SELECT zone_id AS k, COUNT(*) AS n
      FROM posts WHERE author_id = ? AND is_deleted = 0
      GROUP BY zone_id
    `).all(uid)) {
      zoneWeights[r.k] = (zoneWeights[r.k] || 0) + r.n * 2; // 发帖分区 +2/帖
    }
    for (const r of db.prepare(`
      SELECT category AS k, COUNT(*) AS n
      FROM trade_listings WHERE publisher_id = ?
      GROUP BY category
    `).all(uid)) {
      catWeights[r.k] = (catWeights[r.k] || 0) + r.n * 2; // 交易品类 +2/单
    }

    const zoneIds = Object.keys(zoneWeights).map(Number);
    const cats = Object.keys(catWeights);
    const hasProfile = zoneIds.length > 0 || cats.length > 0;

    // 2) 帖推荐：兴趣分区并集内高热帖（非本人）→ 不足额以最新帖补位（去重，恒非本人）
    const posts = [];
    const seenPosts = new Set();
    const pushPost = (r) => {
      if (posts.length >= RECO_POST_LIMIT || seenPosts.has(r.id)) return;
      seenPosts.add(r.id);
      const p = sanitizePost(r);
      p.is_owner = false; // 入选恒为非本人帖（查询已排除），与列表出口同形补齐字段
      posts.push(p);
    };
    if (zoneIds.length) {
      const ph = zoneIds.map(() => '?').join(',');
      db.prepare(`
        ${POST_SELECT} AND p.author_id <> ? AND p.zone_id IN (${ph})
        ORDER BY (p.like_count * 3 + p.view_count) DESC, p.id DESC
        LIMIT ?
      `).all(uid, ...zoneIds, RECO_POST_LIMIT).forEach(pushPost);
    }
    if (posts.length < RECO_POST_LIMIT || !hasProfile) {
      // 补位/回落：最新帖（无行为数据时的整体回落同样走这里，结果=纯最新帖）
      db.prepare(`
        ${POST_SELECT} AND p.author_id <> ?
        ORDER BY p.id DESC LIMIT ?
      `).all(uid, RECO_POST_LIMIT * 2).forEach(pushPost);
    }

    // 3) listing 推荐：兴趣品类在售（非本人，最新优先）→ 不足额以最新在售补位
    const listings = [];
    const seenListings = new Set();
    const pushListing = (r) => {
      if (listings.length >= RECO_LISTING_LIMIT || seenListings.has(r.id)) return;
      seenListings.add(r.id);
      listings.push(sanitizeTradeListItem(r, { is_owner: r.publisher_id === uid }));
    };
    if (cats.length) {
      const ph = cats.map(() => '?').join(',');
      db.prepare(`
        ${LISTING_SELECT} AND l.publisher_id <> ? AND l.category IN (${ph})
        ORDER BY l.id DESC LIMIT ?
      `).all(uid, ...cats, RECO_LISTING_LIMIT).forEach(pushListing);
    }
    if (listings.length < RECO_LISTING_LIMIT || !hasProfile) {
      db.prepare(`
        ${LISTING_SELECT} AND l.publisher_id <> ?
        ORDER BY l.id DESC LIMIT ?
      `).all(uid, RECO_LISTING_LIMIT * 2).forEach(pushListing);
    }

    ok(res, { posts, listings });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
