// 跑腿模块路由：10 端点
// 契约：HTTP 恒 200，{code,message,data}；cursor 分页；状态机非法流转一律 1001
// 并发安全：所有写操作在 better-sqlite3 db.transaction 内完成，接单/放弃先重读订单状态再落库，
//           并以条件 UPDATE + changes===1 双保险防并发超接（一对一模型的核心不变量）
// 数据模型：单表 errand_orders（acceptor_id 即一对一关系载体，无从表，见方案 §4.2）
'use strict';
const express = require('express');
const db = require('../db/index');
const { ok, ApiError } = require('../middleware/resp');
const { auth, optionalAuth } = require('../middleware/auth');
const { sanitizeErrandOrder } = require('../utils/sanitize');
const { awardPoints } = require('../utils/points');
const { UPLOAD_URL_RE } = require('./uploads');

const router = express.Router();

// 违规词黑名单（跑腿专用，刻意不与拼车共用）：
// 拼车禁「收费/酬劳」会误伤跑腿产品本体（有偿互助），跑腿要禁的是中介化、刷单、学术不端与违法内容。
// 命中抛 ApiError(5601)，message 沿用 resp.js 现有「备注含违规表述」（不改 resp.js）
const NOTE_BLACKLIST = /中介|刷单|代刷|代考|代课|代签到|代写|色情|赌博|毒品|诈骗|枪支|迷药/;

const ORDER_TYPES = ['express', 'buy', 'todo'];
const ORDER_STATUSES = ['pending', 'accepted', 'serving', 'completed', 'cancelled'];

// 订单全量查询（LEFT JOIN 带齐双方昵称/头像/手机号，照 carpool TRIP_SELECT 模式）；
// 原始行含 publisher_phone/acceptor_phone 等敏感字段，出口必须过 sanitizeErrandOrder，绝不允许直接外泄
const ORDER_SELECT = `
  SELECT o.*, f.name AS from_location_name, t.name AS to_location_name,
         pu.nickname AS publisher_nickname, pu.avatar AS publisher_avatar, pu.phone AS publisher_phone,
         au.nickname AS acceptor_nickname, au.avatar AS acceptor_avatar, au.phone AS acceptor_phone
  FROM errand_orders o
  JOIN errand_locations f ON f.id = o.from_location_id
  JOIN errand_locations t ON t.id = o.to_location_id
  JOIN users pu ON pu.id = o.publisher_id
  LEFT JOIN users au ON au.id = o.acceptor_id`;

function checkNote(...texts) {
  for (const t of texts) {
    if (typeof t === 'string' && NOTE_BLACKLIST.test(t)) {
      throw new ApiError(5601);
    }
  }
}

// 截止时间选填："YYYY-MM-DD HH:MM" 格式、合法且不早于当前（前端拦截 + 后端兜底双保险）
function validateDeadline(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(v)) {
    throw new ApiError(1001, 'deadline 格式须为 YYYY-MM-DD HH:MM');
  }
  const ts = new Date(v.replace(' ', 'T') + ':00').getTime();
  if (Number.isNaN(ts)) throw new ApiError(1001, 'deadline 不是合法时间');
  if (ts < Date.now()) throw new ApiError(1001, '截止时间不能早于当前时间');
}

// 选填文本：缺省/null 放行；非空时须为 string 且不超长
function checkOptionalText(v, maxLen, label) {
  if (v === undefined || v === null) return;
  if (typeof v !== 'string' || v.length > maxLen) throw new ApiError(1001, `${label}不能超过${maxLen}个字符`);
}

// 订单内部读取（含地点/双方信息）
function getOrderFull(id) {
  return db.prepare(`${ORDER_SELECT} WHERE o.id = ?`).get(id);
}

// is_owner / is_acceptor 服务端用 JWT uid 与 publisher_id/acceptor_id 比对计算，绝不信客户端传入
function identities(row, viewerUid) {
  return {
    is_owner: !!viewerUid && row.publisher_id === viewerUid,
    is_acceptor: !!viewerUid && row.acceptor_id != null && row.acceptor_id === viewerUid,
  };
}

// ========== 1. GET /api/errand/locations 公开：按 type 分组 ==========
router.get('/locations', (_req, res, next) => {
  try {
    const rows = db
      .prepare('SELECT id, type, name, sort FROM errand_locations ORDER BY type ASC, sort ASC, id ASC')
      .all();
    ok(res, {
      express: rows.filter((r) => r.type === 'express'),
      gate: rows.filter((r) => r.type === 'gate'),
      dorm: rows.filter((r) => r.type === 'dorm'),
      teaching: rows.filter((r) => r.type === 'teaching'),
    });
  } catch (err) {
    next(err);
  }
});

// ========== 2. GET /api/errand/orders 广场列表：query{type?,status?,from_id?,to_id?,sort?,cursor?,limit?} ==========
// sort=newest：ORDER BY id DESC，cursor=末条 id
// sort=deadline：ORDER BY (deadline IS NULL), deadline ASC, id DESC（无截止排最后），
//                cursor="<deadline|~>|<id>"（deadline 为 NULL 时用 ~ 占位）
router.get('/orders', optionalAuth, (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const { type, status, from_id, to_id, sort } = req.query;

    if (type !== undefined && !ORDER_TYPES.includes(String(type))) {
      throw new ApiError(1001, 'type 须为 express/buy/todo');
    }
    if (status !== undefined && !ORDER_STATUSES.includes(String(status))) throw new ApiError(1001);
    if (from_id !== undefined && !Number.isInteger(Number(from_id))) throw new ApiError(1001, 'from_id 须为整数');
    if (to_id !== undefined && !Number.isInteger(Number(to_id))) throw new ApiError(1001, 'to_id 须为整数');
    const sortMode = sort === undefined ? 'newest' : String(sort);
    if (!['newest', 'deadline'].includes(sortMode)) throw new ApiError(1001, 'sort 须为 newest 或 deadline');

    let sql = `${ORDER_SELECT} WHERE 1=1`;
    const params = [];
    if (type !== undefined) {
      sql += ' AND o.type = ?';
      params.push(String(type));
    }
    if (status !== undefined) {
      sql += ' AND o.status = ?';
      params.push(String(status));
    }
    if (from_id !== undefined) {
      sql += ' AND o.from_location_id = ?';
      params.push(Number(from_id));
    }
    if (to_id !== undefined) {
      sql += ' AND o.to_location_id = ?';
      params.push(Number(to_id));
    }

    if (sortMode === 'newest') {
      if (req.query.cursor !== undefined) {
        if (!Number.isInteger(Number(req.query.cursor))) throw new ApiError(1001, 'cursor 格式非法');
        sql += ' AND o.id < ?';
        params.push(Number(req.query.cursor));
      }
      sql += ' ORDER BY o.id DESC LIMIT ?';
      params.push(limit + 1);
      const rows = db.prepare(sql).all(...params);
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map((r) => sanitizeErrandOrder(r, identities(r, req.user?.uid)));
      ok(res, { items, next_cursor: hasMore ? String(items[items.length - 1].id) : null });
    } else {
      // deadline 游标：解析 "<deadline|~>|<id>"
      let cursorDeadline = null;
      let cursorId = null;
      if (req.query.cursor !== undefined) {
        const parts = String(req.query.cursor).split('|');
        const d = parts.length === 2 ? parts[0] : null;
        cursorId = parts.length === 2 ? Number(parts[1]) : NaN;
        if (d === null || !(d === '~' || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(d)) || !Number.isInteger(cursorId)) {
          throw new ApiError(1001, 'cursor 格式非法');
        }
        // 格式合法不等于语义合法（如 2026-13-99 99:99 能过正则但非真实日期），
        // 需再过 new Date() 语义校验，与 validateDeadline 同口径：非法即 1001。
        // 注意 new Date 会吞掉「2 月 30 日」这类溢出日期（回卷到 3 月 2 日）不返回 NaN，
        // 因此再补一次回表比对，杜绝回卷日期蒙混过关
        if (d !== '~') {
          const d2 = new Date(d.replace(' ', 'T') + ':00');
          if (Number.isNaN(d2.getTime())) throw new ApiError(1001, 'cursor 格式非法');
          const pad = (n) => String(n).padStart(2, '0');
          const roundTrip =
            `${d2.getFullYear()}-${pad(d2.getMonth() + 1)}-${pad(d2.getDate())} ` +
            `${pad(d2.getHours())}:${pad(d2.getMinutes())}`;
          if (roundTrip !== d) throw new ApiError(1001, 'cursor 格式非法');
        }
        cursorDeadline = d;
      }
      if (cursorDeadline !== null) {
        // 游标语义：按 (deadline IS NULL), deadline ASC, id DESC 取「游标行之后」的行。
        // 游标在非空 deadline 行时，其后还包括全部 NULL 行（NULL 排最后），必须显式包含，否则翻页丢数据
        sql += ` AND ( (? = '~' AND o.deadline IS NULL AND o.id < ?)
                    OR (? <> '~' AND o.deadline > ?)
                    OR (? <> '~' AND o.deadline = ? AND o.id < ?)
                    OR (? <> '~' AND o.deadline IS NULL) )`;
        params.push(cursorDeadline, cursorId, cursorDeadline, cursorDeadline, cursorDeadline, cursorDeadline, cursorId, cursorDeadline);
      }
      sql += ' ORDER BY (o.deadline IS NULL), o.deadline ASC, o.id DESC LIMIT ?';
      params.push(limit + 1);
      const rows = db.prepare(sql).all(...params);
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      const items = page.map((r) => sanitizeErrandOrder(r, identities(r, req.user?.uid)));
      const last = page[page.length - 1];
      ok(res, { items, next_cursor: hasMore && last ? `${last.deadline ?? '~'}|${last.id}` : null });
    }
  } catch (err) {
    next(err);
  }
});

// ========== 3. POST /api/errand/orders 发布需求（auth） ==========
router.post('/orders', auth, (req, res, next) => {
  try {
    const body = req.body || {};
    const { type, deadline } = body;
    const fid = Number(body.from_location_id);
    const tid = Number(body.to_location_id);

    if (!ORDER_TYPES.includes(String(type))) throw new ApiError(1001, 'type 须为 express/buy/todo');
    if (!Number.isInteger(fid) || !Number.isInteger(tid)) throw new ApiError(1001, '取件/送达地点不合法');
    if (fid === tid) throw new ApiError(1001, '取件地与送达地不能相同');
    if (deadline !== undefined && deadline !== null) validateDeadline(deadline);
    checkOptionalText(body.reward_note, 50, '酬劳说明');
    checkOptionalText(body.pickup_info, 200, '取件信息');
    checkOptionalText(body.note, 200, '备注');

    if (!db.prepare('SELECT id FROM errand_locations WHERE id = ?').get(fid)) {
      throw new ApiError(1001, '取件地点不存在');
    }
    if (!db.prepare('SELECT id FROM errand_locations WHERE id = ?').get(tid)) {
      throw new ApiError(1001, '送达地点不存在');
    }
    checkNote(body.reward_note, body.pickup_info, body.note); // 合规：发布内容同样过黑名单

    const result = db.transaction(() => {
      return db
        .prepare(
          `INSERT INTO errand_orders
             (publisher_id, type, from_location_id, to_location_id, deadline, reward_note, pickup_info, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          req.user.uid,
          String(type),
          fid,
          tid,
          deadline ?? null,
          body.reward_note ?? null,
          body.pickup_info ?? null,
          body.note ?? null
        );
    });
    ok(res, sanitizeErrandOrder(getOrderFull(result.lastInsertRowid), { is_owner: true }));
  } catch (err) {
    next(err);
  }
});

// ========== 4. GET /api/errand/orders/:id 详情（optionalAuth，按身份脱敏 + can_accept） ==========
router.get('/orders/:id', optionalAuth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const row = getOrderFull(id);
    if (!row) throw new ApiError(1001, '订单不存在');

    const { is_owner, is_acceptor } = identities(row, req.user?.uid); // 未登录恒 false → 全脱敏
    // can_accept = 已登录 且 status=pending 且 非发布者（未登录恒 false）
    const can_accept = !!req.user && row.status === 'pending' && !is_owner;
    ok(res, { ...sanitizeErrandOrder(row, { is_owner, is_acceptor }), can_accept });
  } catch (err) {
    next(err);
  }
});

// ========== 5. POST /api/errand/orders/:id/accept 接单（auth，一对一先到先得） ==========
// 三重防护：better-sqlite3 同步事务天然串行 + 事务内重读 + 条件 UPDATE changes===1
router.post('/orders/:id/accept', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const { note } = req.body || {};
    checkOptionalText(note, 200, '接单留言');
    if (!getOrderFull(id)) throw new ApiError(1001, '订单不存在');
    checkNote(note);

    db.transaction(() => {
      const order = db.prepare('SELECT * FROM errand_orders WHERE id = ?').get(id); // ① 事务内先重读
      if (!order) throw new ApiError(1001, '订单不存在');
      if (order.publisher_id === req.user.uid) throw new ApiError(4001, '不能接自己发布的订单');
      if (order.status !== 'pending') throw new ApiError(1001, '订单已被他人接走');

      // ② 条件 UPDATE：仅 pending 才写入，changes===0 即被并发抢走（双保险）
      const info = db
        .prepare(
          "UPDATE errand_orders SET acceptor_id = ?, accept_note = ?, status = 'accepted', accepted_at = datetime('now','localtime') WHERE id = ? AND status = 'pending'"
        )
        .run(req.user.uid, note ?? null, id);
      if (info.changes !== 1) throw new ApiError(1001, '订单已被他人接走');
    });

    // 事务外重查返回（此时手机号/取件信息双方互见，is_acceptor=true）
    ok(res, sanitizeErrandOrder(getOrderFull(id), { is_acceptor: true }));
  } catch (err) {
    next(err);
  }
});

// ========== 6. DELETE /api/errand/orders/:id 发起人取消（auth 仅发起人） ==========
// pending 免填原因；accepted/serving 必填 reason（双方可能已互见手机号/线下接触，无理由无法界定责任）
router.delete('/orders/:id', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const { reason } = req.body || {};
    checkOptionalText(reason, 100, '取消原因');
    const row = db.prepare('SELECT * FROM errand_orders WHERE id = ?').get(id);
    if (!row) throw new ApiError(1001, '订单不存在');
    if (row.publisher_id !== req.user.uid) throw new ApiError(4001);
    checkNote(reason);

    db.transaction(() => {
      const order = db.prepare('SELECT * FROM errand_orders WHERE id = ?').get(id); // 事务内先重读
      if (!order) throw new ApiError(1001, '订单不存在');
      if (order.publisher_id !== req.user.uid) throw new ApiError(4001);
      if (order.status === 'pending') {
        const info = db
          .prepare(
            "UPDATE errand_orders SET status = 'cancelled', cancelled_at = datetime('now','localtime'), cancel_reason = ? WHERE id = ? AND status = 'pending'"
          )
          .run(reason ?? null, id);
        if (info.changes !== 1) throw new ApiError(1001, '订单当前状态不支持该操作');
      } else if (order.status === 'accepted' || order.status === 'serving') {
        if (typeof reason !== 'string' || reason.length < 1) {
          throw new ApiError(1001, '已接单的订单取消须填写原因');
        }
        const info = db
          .prepare(
            "UPDATE errand_orders SET status = 'cancelled', cancelled_at = datetime('now','localtime'), cancel_reason = ? WHERE id = ? AND status IN ('accepted','serving')"
          )
          .run(reason, id);
        if (info.changes !== 1) throw new ApiError(1001, '订单当前状态不支持该操作');
      } else {
        throw new ApiError(1001, '订单当前状态不支持该操作'); // completed/cancelled 终态拒绝一切流转
      }
    });
    ok(res, { cancelled: true, status: 'cancelled' });
  } catch (err) {
    next(err);
  }
});

// ========== 7. DELETE /api/errand/orders/:id/accept 接单人放弃（auth 仅接单人，回退 pending 重新招募） ==========
// 仅 accepted 可放弃且 reason 必填；serving 已取件后放弃易生纠纷，只能由发起人取消
router.delete('/orders/:id/accept', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const { reason } = req.body || {};
    if (typeof reason !== 'string' || reason.length < 1 || reason.length > 100) {
      throw new ApiError(1001, '放弃原因必填且不超过100个字符');
    }
    const row = db.prepare('SELECT * FROM errand_orders WHERE id = ?').get(id);
    if (!row) throw new ApiError(1001, '订单不存在');
    if (row.acceptor_id !== req.user.uid) throw new ApiError(4001);
    checkNote(reason);

    db.transaction(() => {
      const order = db.prepare('SELECT * FROM errand_orders WHERE id = ?').get(id); // 事务内先重读
      if (!order) throw new ApiError(1001, '订单不存在');
      if (order.acceptor_id !== req.user.uid) throw new ApiError(4001);
      if (order.status === 'serving') throw new ApiError(1001, '服务已开始，不可放弃，请与发起人沟通');
      if (order.status !== 'accepted') throw new ApiError(1001, '订单当前状态不支持该操作');
      // 条件 UPDATE 回退 pending：acceptor_id/accept_note/accepted_at 置 NULL，changes 必须为 1
      const info = db
        .prepare(
          "UPDATE errand_orders SET acceptor_id = NULL, accept_note = NULL, accepted_at = NULL, status = 'pending' WHERE id = ? AND acceptor_id = ? AND status = 'accepted'"
        )
        .run(id, req.user.uid);
      if (info.changes !== 1) throw new ApiError(1001, '订单当前状态不支持该操作');
    });
    ok(res, { status: 'pending', requeued: true });
  } catch (err) {
    next(err);
  }
});

// ========== 8. POST /api/errand/orders/:id/start 接单人标记「已取件」（auth 仅接单人，accepted→serving） ==========
router.post('/orders/:id/start', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    db.transaction(() => {
      const order = db.prepare('SELECT * FROM errand_orders WHERE id = ?').get(id); // 事务内先重读
      if (!order) throw new ApiError(1001, '订单不存在');
      if (order.acceptor_id !== req.user.uid) throw new ApiError(4001);
      if (order.status !== 'accepted') throw new ApiError(1001, '订单当前状态不支持该操作');
      const info = db
        .prepare(
          "UPDATE errand_orders SET status = 'serving' WHERE id = ? AND acceptor_id = ? AND status = 'accepted'"
        )
        .run(id, req.user.uid);
      if (info.changes !== 1) throw new ApiError(1001, '订单当前状态不支持该操作');
    });
    ok(res, { status: 'serving' });
  } catch (err) {
    next(err);
  }
});

// ========== 9. POST /api/errand/orders/:id/complete 发起人确认完成（auth 仅发起人） ==========
// S2：可选 body.proof_image（B7 完成凭证截图，单张 /uploads/ 链接，上传端点产出）随确认完成落库
// S3 C4：完成事务内双方各发 +5 积分（reason=errand_complete，ref=订单 id）；
//        站内激励非真钱，平台不代收付（酬劳语义仍为线下自付，合规提示在详情页保留）
router.post('/orders/:id/complete', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const { proof_image } = req.body || {};
    let proof = null;
    if (proof_image !== undefined && proof_image !== null && proof_image !== '') {
      if (typeof proof_image !== 'string' || !UPLOAD_URL_RE.test(proof_image)) {
        throw new ApiError(1001, '凭证图片链接不合法');
      }
      proof = proof_image;
    }
    db.transaction(() => {
      const order = db.prepare('SELECT * FROM errand_orders WHERE id = ?').get(id); // 事务内先重读
      if (!order) throw new ApiError(1001, '订单不存在');
      if (order.publisher_id !== req.user.uid) throw new ApiError(4001);
      if (!['accepted', 'serving'].includes(order.status)) throw new ApiError(1001, '订单当前状态不支持该操作');
      const info = db
        .prepare(
          "UPDATE errand_orders SET status = 'completed', completed_at = datetime('now','localtime'), proof_image = ? WHERE id = ? AND status IN ('accepted','serving')"
        )
        .run(proof, id);
      if (info.changes !== 1) throw new ApiError(1001, '订单当前状态不支持该操作');
      awardPoints(order.publisher_id, 'errand_complete', id);
      if (order.acceptor_id != null) awardPoints(order.acceptor_id, 'errand_complete', id);
    });
    ok(res, { status: 'completed' });
  } catch (err) {
    next(err);
  }
});

// ========== 10. GET /api/errand/my 我的跑腿：query{role:"publisher"|"acceptor",cursor?,limit?} ==========
// 单表模型不做 {participant,trip} 包装，items 直接是 order 数组；
// role=acceptor 不含已放弃回退的订单（acceptor_id 已置 NULL，见方案 §4.2）
router.get('/my', auth, (req, res, next) => {
  try {
    const role = req.query.role === undefined ? 'publisher' : String(req.query.role);
    if (!['publisher', 'acceptor'].includes(role)) throw new ApiError(1001, 'role 须为 publisher 或 acceptor');
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const hasCursor = req.query.cursor !== undefined;
    const cursor = hasCursor ? Number(req.query.cursor) : null;
    if (hasCursor && !Number.isInteger(cursor)) throw new ApiError(1001);

    let sql = role === 'acceptor' ? `${ORDER_SELECT} WHERE o.acceptor_id = ?` : `${ORDER_SELECT} WHERE o.publisher_id = ?`;
    const params = [req.user.uid];
    if (hasCursor) {
      sql += ' AND o.id < ?';
      params.push(cursor);
    }
    sql += ' ORDER BY o.id DESC LIMIT ?';
    params.push(limit + 1);
    const rows = db.prepare(sql).all(...params);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((r) =>
      role === 'acceptor' ? sanitizeErrandOrder(r, { is_acceptor: true }) : sanitizeErrandOrder(r, { is_owner: true })
    );
    ok(res, { items, next_cursor: hasMore ? String(items[items.length - 1].id) : null });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
