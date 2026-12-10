// 种子数据：4 个分区
'use strict';
const db = require('./index');

const zones = [
  { key: 'course',        name: '课程交流', sort: 1 },
  { key: 'campus',        name: '校园时事', sort: 2 },
  { key: 'social',        name: '社会热点', sort: 3 },
  { key: 'international', name: '国际形势', sort: 4 },
];

const upsert = db.prepare('INSERT INTO zones (key, name, sort) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET name=excluded.name, sort=excluded.sort');
for (const z of zones) upsert.run(z.key, z.name, z.sort);
console.log('[seed] zones ready:', db.prepare('SELECT COUNT(*) AS c FROM zones').get().c);

// 拼车地点：22 个（campus 8 / city 10 / transport 4）
const carpoolLocations = [
  // campus 校园（8）
  { type: 'campus',    name: '韩师校本部正门',   sort: 1 },
  { type: 'campus',    name: '韩师东门',         sort: 2 },
  { type: 'campus',    name: '韩师西区校门',     sort: 3 },
  { type: 'campus',    name: '韩师图书馆',       sort: 4 },
  { type: 'campus',    name: '韩师信息楼',       sort: 5 },
  { type: 'campus',    name: '东丽学生宿舍区',   sort: 6 },
  { type: 'campus',    name: '西区学生宿舍区',   sort: 7 },
  { type: 'campus',    name: '韩师田径场',       sort: 8 },
  // city 市区（10）
  { type: 'city',      name: '牌坊街（太平路）', sort: 1 },
  { type: 'city',      name: '广济桥（湘子桥）', sort: 2 },
  { type: 'city',      name: '开元寺',           sort: 3 },
  { type: 'city',      name: '潮州西湖公园',     sort: 4 },
  { type: 'city',      name: '人民广场',         sort: 5 },
  { type: 'city',      name: '大润发商圈',       sort: 6 },
  { type: 'city',      name: '潮州市中心医院',   sort: 7 },
  { type: 'city',      name: '潮州汽车总站',     sort: 8 },
  { type: 'city',      name: '意溪镇',           sort: 9 },
  { type: 'city',      name: '枫溪广场',         sort: 10 },
  // transport 交通枢纽（4）
  { type: 'transport', name: '潮汕高铁站',       sort: 1 },
  { type: 'transport', name: '潮州火车站',       sort: 2 },
  { type: 'transport', name: '揭阳潮汕国际机场', sort: 3 },
  { type: 'transport', name: '潮安汽车站',       sort: 4 },
];

const insertLoc = db.prepare('INSERT INTO carpool_locations (type, name, sort) VALUES (?, ?, ?)');
// carpool_locations 无 (type,name) 唯一约束，按「查重→插入/更新」保证幂等（同 zones upsert 模式的等价实现）
for (const loc of carpoolLocations) {
  const exist = db.prepare('SELECT id FROM carpool_locations WHERE type = ? AND name = ?').get(loc.type, loc.name);
  if (exist) {
    db.prepare('UPDATE carpool_locations SET sort = ? WHERE id = ?').run(loc.sort, exist.id);
  } else {
    insertLoc.run(loc.type, loc.name, loc.sort);
  }
}
console.log('[seed] carpool_locations ready:', db.prepare('SELECT COUNT(*) AS c FROM carpool_locations').get().c);

// 跑腿预设地点：17 个（express 3 / gate 3 / dorm 5 / teaching 6）
// (type,name) 有唯一约束，标准 upsert 幂等（见 schema.sql errand_locations UNIQUE(type, name)）
const errandLocations = [
  // express 快递点（3）
  { type: 'express',   name: '东丽快递服务中心（菜鸟驿站）', sort: 1 },
  { type: 'express',   name: '西区快递服务中心',             sort: 2 },
  { type: 'express',   name: '韩师邮政营业所',               sort: 3 },
  // gate 校门（3）
  { type: 'gate',      name: '韩师校本部正门',               sort: 1 },
  { type: 'gate',      name: '韩师东门',                     sort: 2 },
  { type: 'gate',      name: '韩师西区校门',                 sort: 3 },
  // dorm 宿舍区（5）
  { type: 'dorm',      name: '东丽A区',                      sort: 1 },
  { type: 'dorm',      name: '东丽B区',                      sort: 2 },
  { type: 'dorm',      name: '东丽C区',                      sort: 3 },
  { type: 'dorm',      name: '东丽D区',                      sort: 4 },
  { type: 'dorm',      name: '西区学生宿舍区',               sort: 5 },
  // teaching 教学与生活区（6）
  { type: 'teaching',  name: '韩师信息楼',                   sort: 1 },
  { type: 'teaching',  name: '韩师图书馆',                   sort: 2 },
  { type: 'teaching',  name: '文科楼',                       sort: 3 },
  { type: 'teaching',  name: '理科楼',                       sort: 4 },
  { type: 'teaching',  name: '东丽食堂',                     sort: 5 },
  { type: 'teaching',  name: '西区食堂',                     sort: 6 },
];

const upsertErrandLoc = db.prepare(
  'INSERT INTO errand_locations (type, name, sort) VALUES (?, ?, ?) ' +
  'ON CONFLICT(type, name) DO UPDATE SET sort = excluded.sort'
);
for (const loc of errandLocations) upsertErrandLoc.run(loc.type, loc.name, loc.sort);
console.log('[seed] errand_locations ready:', db.prepare('SELECT COUNT(*) AS c FROM errand_locations').get().c);

// 交易面交点：18 个（gate 3 / teaching 5 / dorm 5 / life 5）
// 语义是「可站立等人的具体位置」（门口/门厅/入口），与跑腿的"区块"粒度区分（方案 §3.2/§3.3）
// (type,name) 有唯一约束，标准 upsert 幂等
const tradeLocations = [
  // gate 校门（3）
  { type: 'gate',     name: '韩师校本部正门',           sort: 1 },
  { type: 'gate',     name: '韩师东门',                 sort: 2 },
  { type: 'gate',     name: '韩师西区校门',             sort: 3 },
  // teaching 教学区（5）
  { type: 'teaching', name: '韩师图书馆门口',           sort: 1 },
  { type: 'teaching', name: '韩师信息楼门口',           sort: 2 },
  { type: 'teaching', name: '文科楼门口',               sort: 3 },
  { type: 'teaching', name: '理科楼门口',               sort: 4 },
  { type: 'teaching', name: '韩师田径场入口',           sort: 5 },
  // dorm 宿舍区（5）
  { type: 'dorm',     name: '东丽A区门厅',              sort: 1 },
  { type: 'dorm',     name: '东丽B区门厅',              sort: 2 },
  { type: 'dorm',     name: '东丽C区门厅',              sort: 3 },
  { type: 'dorm',     name: '东丽D区门厅',              sort: 4 },
  { type: 'dorm',     name: '西区学生宿舍区门厅',       sort: 5 },
  // life 生活区（5）
  { type: 'life',     name: '东丽食堂门口',             sort: 1 },
  { type: 'life',     name: '西区食堂门口',             sort: 2 },
  { type: 'life',     name: '东丽快递服务中心门口',     sort: 3 },
  { type: 'life',     name: '西区快递服务中心门口',     sort: 4 },
  { type: 'life',     name: '校医院门口',               sort: 5 },
];

const upsertTradeLoc = db.prepare(
  'INSERT INTO trade_locations (type, name, sort) VALUES (?, ?, ?) ' +
  'ON CONFLICT(type, name) DO UPDATE SET sort = excluded.sort'
);
for (const loc of tradeLocations) upsertTradeLoc.run(loc.type, loc.name, loc.sort);
console.log('[seed] trade_locations ready:', db.prepare('SELECT COUNT(*) AS c FROM trade_locations').get().c);
