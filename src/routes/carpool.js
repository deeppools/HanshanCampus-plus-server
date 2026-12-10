// 拼车模块路由：10 端点
// 契约：HTTP 恒 200，{code,message,data}；cursor 分页；状态机非法流转一律 1001
// 并发安全：所有写操作在 better-sqlite3 db.transaction 内完成，报名/审批先重读行程状态再落库
'use strict';
const express = require('express');
const db = require('../db/index');
const { ok, ApiError } = require('../middleware/resp');
const { auth, optionalAuth } = require('../middleware/auth');
const { sanitizeTrip, sanitizeParticipant } = require('../utils/sanitize');

const router = express.Router();

// 违规词黑名单：命中即 5601「备注含违规表述」（合规红线，防黑车中介导流）
const NOTE_BLACKLIST = /中介|代订|代购|加价|收费|包车拉客/;

const TRIP_SELECT = `
  SELECT t.*, f.name AS from_location_name, tt.name AS to_location_name,
         u.nickname AS driver_nickname, u.avatar AS driver_avatar
  FROM carpool_trips t
  JOIN carpool_locations f ON f.id = t.from_location_id
  JOIN carpool_locations tt ON tt.id = t.to_location_id
  JOIN users u ON u.id = t.driver_id`;

const PARTICIPANT_SELECT = `
  SELECT cp.*, u.nickname AS user_nickname, u.avatar AS user_avatar, u.phone AS user_phone
  FROM carpool_participants cp JOIN users u ON u.id = cp.user_id`;

function checkNote(...texts) {
  for (const t of texts) {
    if (typeof t === 'string' && NOTE_BLACKLIST.test(t)) {
      throw new ApiError(5601);
    }
  }
}

// 校验 depart_at："YYYY-MM-DD HH:MM" 格式且不早于当前时间
function validateDepartAt(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(v)) {
    throw new ApiError(1001, 'depart_at 格式须为 YYYY-MM-DD HH:MM');
  }
  const ts = new Date(v.replace(' ', 'T') + ':00').getTime();
  if (Number.isNaN(ts)) throw new ApiError(1001, 'depart_at 不是合法时间');
  if (ts < Date.now()) throw new ApiError(1001, '出发时间不能早于当前时间');
}

// 行程内部读取（含地点/车主信息）
function getTripFull(id) {
  return db.prepare(`${TRIP_SELECT} WHERE t.id = ?`).get(id);
}

// 查看方是否具备手机号互见资格：车主本人，或该行程 accepted 的乘客
function canSeePhone(trip, viewerUid) {
  if (!viewerUid) return false;
  if (trip.driver_id === viewerUid) return true;
  return !!db
    .prepare("SELECT id FROM carpool_participants WHERE trip_id = ? AND user_id = ? AND status = 'accepted'")
    .get(trip.id, viewerUid);
}

// ========== 1. GET /api/carpool/locations 公开：按 type 分组 ==========
router.get('/locations', (_req, res, next) => {
  try {
    const rows = db
      .prepare('SELECT id, type, name, sort FROM carpool_locations ORDER BY type ASC, sort ASC, id ASC')
      .all();
    ok(res, {
      campus: rows.filter((r) => r.type === 'campus'),
      city: rows.filter((r) => r.type === 'city'),
      transport: rows.filter((r) => r.type === 'transport'),
    });
  } catch (err) {
    next(err);
  }
});

// ========== 2. GET /api/carpool/trips 列表：query{date?,from_id?,to_id?,status?,cursor,limit=10} ==========
router.get('/trips', optionalAuth, (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const { date, from_id, to_id, status } = req.query;

    let sql = `${TRIP_SELECT} WHERE 1=1`;
    const params = [];
    if (date !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new ApiError(1001, 'date 格式须为 YYYY-MM-DD');
      sql += " AND substr(t.depart_at, 1, 10) = ?";
      params.push(String(date));
    }
    if (from_id !== undefined) {
      if (!Number.isInteger(Number(from_id))) throw new ApiError(1001);
      sql += ' AND t.from_location_id = ?';
      params.push(Number(from_id));
    }
    if (to_id !== undefined) {
      if (!Number.isInteger(Number(to_id))) throw new ApiError(1001);
      sql += ' AND t.to_location_id = ?';
      params.push(Number(to_id));
    }
    if (status !== undefined) {
      if (!['recruiting', 'full', 'departed', 'cancelled'].includes(String(status))) throw new ApiError(1001);
      sql += ' AND t.status = ?';
      params.push(String(status));
    }
    if (req.query.cursor !== undefined) {
      if (!Number.isInteger(Number(req.query.cursor))) throw new ApiError(1001);
      sql += ' AND t.id < ?';
      params.push(Number(req.query.cursor));
    }
    sql += ' ORDER BY t.id DESC LIMIT ?';
    params.push(limit + 1);

    const rows = db.prepare(sql).all(...params);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((r) =>
      sanitizeTrip(r, { is_owner: !!req.user && r.driver_id === req.user.uid })
    );
    ok(res, { items, next_cursor: hasMore ? String(items[items.length - 1].id) : null });
  } catch (err) {
    next(err);
  }
});

// ========== 3. POST /api/carpool/trips 发布行程（auth） ==========
router.post('/trips', auth, (req, res, next) => {
  try {
    const { from_location_id, to_location_id, from_note, to_note, depart_at, seats_total, cost_mode, note } =
      req.body || {};
    const fid = Number(from_location_id);
    const tid = Number(to_location_id);
    const seats = Number(seats_total);
    if (!Number.isInteger(fid) || !Number.isInteger(tid)) throw new ApiError(1001, '出发/目的地点不合法');
    if (fid === tid) throw new ApiError(1001, '出发地与目的地不能相同');
    if (!Number.isInteger(seats) || seats < 1 || seats > 6) throw new ApiError(1001, '座位数须为 1-6');
    if (!['aa', 'host'].includes(cost_mode)) throw new ApiError(1001, 'cost_mode 须为 aa 或 host');
    if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 200)) {
      throw new ApiError(1001, '备注不能超过200个字符');
    }
    for (const t of [from_note, to_note]) {
      if (t !== undefined && t !== null && (typeof t !== 'string' || t.length > 50)) {
        throw new ApiError(1001, '地点备注不能超过50个字符');
      }
    }
    validateDepartAt(depart_at);
    checkNote(note, from_note, to_note); // 合规：发布备注同样过黑名单
    if (!db.prepare('SELECT id FROM carpool_locations WHERE id = ?').get(fid)) throw new ApiError(1001, '出发地点不存在');
    if (!db.prepare('SELECT id FROM carpool_locations WHERE id = ?').get(tid)) throw new ApiError(1001, '目的地点不存在');

    const result = db.transaction(() => {
      return db
        .prepare(
          `INSERT INTO carpool_trips
             (driver_id, from_location_id, to_location_id, from_note, to_note, depart_at, seats_total, cost_mode, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          req.user.uid,
          fid,
          tid,
          from_note ?? null,
          to_note ?? null,
          depart_at,
          seats,
          cost_mode,
          note ?? null
        );
    });
    ok(res, sanitizeTrip(getTripFull(result.lastInsertRowid), { is_owner: true }));
  } catch (err) {
    next(err);
  }
});

// ========== 4. GET /api/carpool/trips/:id 详情：trip + participants(脱敏) + my_join + is_owner ==========
router.get('/trips/:id', optionalAuth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const trip = getTripFull(id);
    if (!trip) throw new ApiError(1001, '行程不存在');

    const isOwner = !!req.user && trip.driver_id === req.user.uid;
    const seePhone = canSeePhone(trip, req.user?.uid); // 未登录恒 false → 全脱敏
    const participants = db
      .prepare(`${PARTICIPANT_SELECT} WHERE cp.trip_id = ? ORDER BY cp.id ASC`)
      .all(id)
      .map((p) => sanitizeParticipant(p, { canSeePhone: seePhone }));

    let myJoin = null;
    if (req.user) {
      const mine = db
        .prepare('SELECT id, status, note, created_at FROM carpool_participants WHERE trip_id = ? AND user_id = ?')
        .get(id, req.user.uid);
      if (mine) {
        myJoin = { participant_id: mine.id, status: mine.status, note: mine.note, created_at: mine.created_at };
      }
    }
    ok(res, { ...sanitizeTrip(trip, { is_owner: isOwner }), participants, my_join: myJoin });
  } catch (err) {
    next(err);
  }
});

// ========== 5. DELETE /api/carpool/trips/:id 车主取消（软删 status→cancelled） ==========
router.delete('/trips/:id', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const trip = db.prepare('SELECT * FROM carpool_trips WHERE id = ?').get(id);
    if (!trip) throw new ApiError(1001, '行程不存在');
    if (trip.driver_id !== req.user.uid) throw new ApiError(4001);
    if (trip.status === 'cancelled') throw new ApiError(1001, '行程当前状态不支持该操作');
    db.transaction(() => {
      db.prepare("UPDATE carpool_trips SET status = 'cancelled' WHERE id = ?").run(id);
    });
    ok(res, { cancelled: true });
  } catch (err) {
    next(err);
  }
});

// ========== 6. POST /api/carpool/trips/:id/join 报名占座（auth，事务内先重读状态） ==========
router.post('/trips/:id/join', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const { note } = req.body || {};
    if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 200)) {
      throw new ApiError(1001, '备注不能超过200个字符');
    }
    checkNote(note);

    const result = db.transaction(() => {
      // 事务内重读行程状态与占座数，防并发超卖
      const trip = db.prepare('SELECT * FROM carpool_trips WHERE id = ?').get(id);
      if (!trip) throw new ApiError(1001, '行程不存在');
      if (trip.driver_id === req.user.uid) throw new ApiError(4001, '不能报名自己的行程');
      if (!['recruiting', 'full'].includes(trip.status)) {
        throw new ApiError(1001, '行程当前状态不支持该操作');
      }

      // 先查报名记录再查座位：rejected/重复报名的提示优先于「座位已被抢完」，避免满员时误导
      const existed = db
        .prepare('SELECT * FROM carpool_participants WHERE trip_id = ? AND user_id = ?')
        .get(id, req.user.uid);
      if (existed && existed.status === 'rejected') {
        throw new ApiError(1001, '报名已被车主拒绝，不能再报名该行程');
      }
      if (existed && ['pending', 'accepted'].includes(existed.status)) {
        throw new ApiError(1001, '已报名该行程，请勿重复报名');
      }
      if (trip.seats_taken >= trip.seats_total) throw new ApiError(1001, '座位已被抢完');

      let participantId;
      if (existed) {
        // quit 后可再报名：恢复原记录为 pending
        db.prepare("UPDATE carpool_participants SET status = 'pending', note = ? WHERE id = ?").run(
          note ?? null,
          existed.id
        );
        participantId = existed.id;
      } else {
        const info = db
          .prepare('INSERT INTO carpool_participants (trip_id, user_id, status, note) VALUES (?, ?, ?, ?)')
          .run(id, req.user.uid, 'pending', note ?? null);
        participantId = info.lastInsertRowid;
      }

      const seatsTaken = trip.seats_taken + 1;
      // 报名占座 +1；达上限自动 full
      const newStatus = seatsTaken >= trip.seats_total ? 'full' : trip.status;
      db.prepare('UPDATE carpool_trips SET seats_taken = ?, status = ? WHERE id = ?').run(
        seatsTaken,
        newStatus,
        id
      );
      return { participantId, tripStatus: newStatus, seatsTaken };
    });

    const participant = db.prepare(`${PARTICIPANT_SELECT} WHERE cp.id = ?`).get(result.participantId);
    ok(res, {
      participant: sanitizeParticipant(participant, { canSeePhone: false }),
      trip_status: result.tripStatus,
      seats_taken: result.seatsTaken,
    });
  } catch (err) {
    next(err);
  }
});

// ========== 7. DELETE /api/carpool/trips/:id/join 退出报名（auth 仅本人） ==========
router.delete('/trips/:id/join', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    db.transaction(() => {
      const trip = db.prepare('SELECT * FROM carpool_trips WHERE id = ?').get(id);
      if (!trip) throw new ApiError(1001, '行程不存在');
      if (!['recruiting', 'full'].includes(trip.status)) {
        throw new ApiError(1001, '行程当前状态不支持该操作');
      }
      const p = db
        .prepare('SELECT * FROM carpool_participants WHERE trip_id = ? AND user_id = ?')
        .get(id, req.user.uid);
      if (!p || !['pending', 'accepted'].includes(p.status)) {
        throw new ApiError(1001, '您未报名该行程');
      }
      db.prepare("UPDATE carpool_participants SET status = 'quit' WHERE id = ?").run(p.id);
      const seatsTaken = Math.max(trip.seats_taken - 1, 0);
      // 从 full 回落自动回 recruiting
      const newStatus = trip.status === 'full' && seatsTaken < trip.seats_total ? 'recruiting' : trip.status;
      db.prepare('UPDATE carpool_trips SET seats_taken = ?, status = ? WHERE id = ?').run(
        seatsTaken,
        newStatus,
        id
      );
    });
    ok(res, { quit: true });  } catch (err) {
    next(err);
  }
});

// ========== 8. PUT /api/carpool/participants/:id 车主审批 accept|reject ==========
router.put('/participants/:id', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    const { action } = req.body || {};
    if (!['accept', 'reject'].includes(action)) throw new ApiError(1001, 'action 须为 accept 或 reject');

    const result = db.transaction(() => {
      const p = db.prepare('SELECT * FROM carpool_participants WHERE id = ?').get(id);
      if (!p) throw new ApiError(1001, '报名记录不存在');
      const trip = db.prepare('SELECT * FROM carpool_trips WHERE id = ?').get(p.trip_id);
      if (trip.driver_id !== req.user.uid) throw new ApiError(4001);
      if (!['recruiting', 'full'].includes(trip.status)) {
        throw new ApiError(1001, '行程当前状态不支持该操作');
      }
      if (!['pending', 'accepted'].includes(p.status)) {
        throw new ApiError(1001, '该报名当前状态不支持审批');
      }

      if (action === 'accept') {
        // 座位在报名（join）时已占，accept 仅做状态迁移，不重复计数
        if (p.status !== 'pending') {
          throw new ApiError(1001, '该报名当前状态不支持审批');
        }
        db.prepare("UPDATE carpool_participants SET status = 'accepted' WHERE id = ?").run(id);
      } else {
        // reject 释放占座；trip 从 full 回 recruiting
        db.prepare("UPDATE carpool_participants SET status = 'rejected' WHERE id = ?").run(id);
        const held = ['pending', 'accepted'].includes(p.status);
        const seatsTaken = held ? Math.max(trip.seats_taken - 1, 0) : trip.seats_taken;
        const newStatus = trip.status === 'full' && seatsTaken < trip.seats_total ? 'recruiting' : trip.status;
        db.prepare('UPDATE carpool_trips SET seats_taken = ?, status = ? WHERE id = ?').run(
          seatsTaken,
          newStatus,
          trip.id
        );
      }
      return { tripId: trip.id };
    });

    const participant = db.prepare(`${PARTICIPANT_SELECT} WHERE cp.id = ?`).get(id);
    const trip = getTripFull(result.tripId);
    ok(res, {
      participant: sanitizeParticipant(participant, { canSeePhone: true }), // 车主审批后可互见
      trip_status: trip.status,
      seats_taken: trip.seats_taken,
    });
  } catch (err) {
    next(err);
  }
});

// ========== 9. POST /api/carpool/trips/:id/depart 车主确认出发 ==========
// pending 参与者保留原态（行程已出发不再受理审批/退出，见端点 7/8 的状态守卫）
router.post('/trips/:id/depart', auth, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new ApiError(1001);
    db.transaction(() => {
      const trip = db.prepare('SELECT * FROM carpool_trips WHERE id = ?').get(id);
      if (!trip) throw new ApiError(1001, '行程不存在');
      if (trip.driver_id !== req.user.uid) throw new ApiError(4001);
      if (!['recruiting', 'full'].includes(trip.status)) {
        throw new ApiError(1001, '行程当前状态不支持该操作');
      }
      // departure 只改行程状态
      db.prepare("UPDATE carpool_trips SET status = 'departed' WHERE id = ?").run(id);
    });
    ok(res, { status: 'departed' });
  } catch (err) {
    next(err);
  }
});

// ========== 10. GET /api/carpool/my query{role:"driver"|"passenger",cursor} ==========
router.get('/my', auth, (req, res, next) => {
  try {
    const role = req.query.role || 'driver';
    if (!['driver', 'passenger'].includes(String(role))) throw new ApiError(1001);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const hasCursor = req.query.cursor !== undefined;
    const cursor = hasCursor ? Number(req.query.cursor) : null;
    if (hasCursor && !Number.isInteger(cursor)) throw new ApiError(1001);

    if (role === 'driver') {
      let sql = `${TRIP_SELECT} WHERE t.driver_id = ?`;
      const params = [req.user.uid];
      if (hasCursor) {
        sql += ' AND t.id < ?';
        params.push(cursor);
      }
      sql += ' ORDER BY t.id DESC LIMIT ?';
      params.push(limit + 1);
      const rows = db.prepare(sql).all(...params);
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map((r) => sanitizeTrip(r, { is_owner: true }));
      ok(res, { items, next_cursor: hasMore ? String(items[items.length - 1].id) : null });
    } else {
      // passenger：我参与的所有态（含 rejected/quit）
      let sql = `${PARTICIPANT_SELECT} WHERE cp.user_id = ?`;
      const params = [req.user.uid];
      if (hasCursor) {
        sql += ' AND cp.id < ?';
        params.push(cursor);
      }
      sql += ' ORDER BY cp.id DESC LIMIT ?';
      params.push(limit + 1);
      const rows = db.prepare(sql).all(...params);
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map((p) => {
        const trip = getTripFull(p.trip_id);
        return {
          participant: sanitizeParticipant(p, { canSeePhone: false }),
          trip: sanitizeTrip(trip, { is_owner: trip.driver_id === req.user.uid }),
        };
      });
      ok(res, { items, next_cursor: hasMore ? String(rows[limit - 1].id) : null });
    }
  } catch (err) {
    next(err);
  }
});

module.exports = router;
