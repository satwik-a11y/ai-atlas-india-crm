'use strict';
const fs = require('fs');
const initSqlJs = require('sql.js');

async function inspect() {
  const SQL = await initSqlJs();
  const dbBuffer = fs.readFileSync('data/atlas.db');
  const db = new SQL.Database(dbBuffer);

  console.log('=== CLAIMS SCHEMA ===');
  const claimsCols = db.exec("PRAGMA table_info(provider_claims);")[0].values.map(c => c[1]);
  console.log('Claims columns:', claimsCols.join(', '));

  console.log('=== CLAIMS SAMPLE ===');
  const claimsRes = db.exec("SELECT * FROM provider_claims LIMIT 3;");
  console.log(claimsRes[0].values);

  console.log('=== COMPARISONS SCHEMA ===');
  const compCols = db.exec("PRAGMA table_info(provider_comparisons);")[0].values.map(c => c[1]);
  console.log('Comparisons columns:', compCols.join(', '));
  const compRes = db.exec("SELECT * FROM provider_comparisons;");
  if (compRes.length > 0) {
    console.log(compRes[0].values);
  }

  console.log('=== AUDIT LOG RECENT (LAST 5) ===');
  const auditRes = db.exec("SELECT id, entity_type, entity_id, action, actor, created_at FROM audit_log ORDER BY id DESC LIMIT 5;");
  if (auditRes.length > 0) {
    console.table(auditRes[0].values.map(r => ({ id: r[0], entity: r[1], entity_id: r[2], action: r[3], actor: r[4], created: r[5] })));
  }

  console.log('=== CHECK SENSITIVE DATA IN DB ===');
  // Check if any secrets, tokens or private data are in tables
  const userTables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';")[0].values.map(r => r[0]);
  console.log('All tables:', userTables.join(', '));
}

inspect().catch(err => {
  console.error(err);
  process.exit(1);
});
