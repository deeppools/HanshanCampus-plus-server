// S3 积分发放（C4）：站内激励账本，只增不改（余额=SUM(delta)），积分非真钱、不可提现、不代收付。
// 防重：UNIQUE(user_id, reason, ref) + INSERT OR IGNORE——同一单据对同一人至多发放一次。
// 调用纪律：必须在完成状态流转的同一 db.transaction 内调用（与状态变更同生共死，杜绝「状态没改成积分照发」）
'use strict';
const db = require('../db/index');

const AWARD_DELTA = 5;

function awardPoints(userId, reason, ref) {
  if (!Number.isInteger(userId) || userId == null) return; // 无对手方（如未被接单）静默跳过
  db.prepare('INSERT OR IGNORE INTO points_ledger (user_id, delta, reason, ref) VALUES (?, ?, ?, ?)').run(
    userId,
    AWARD_DELTA,
    reason,
    ref
  );
}

module.exports = { awardPoints, AWARD_DELTA };
