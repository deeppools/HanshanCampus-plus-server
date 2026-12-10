// 建库：读取 schema.sql 执行建表
'use strict';
const fs = require('fs');
const path = require('path');
const db = require('./index');

const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8');
db.exec(schema);

const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
console.log(`[init] driver=${db._driver} tables=`, tables.map((t) => t.name).join(','));
