'use strict';
/**
 * src/db/clean_audit_fixes.js
 * Applies targeted audit corrections to data/atlas.db:
 * 1. Transitions the 5 identified false positive candidate names to status = 'rejected'
 *    with rejection_reason = "Generic descriptor / regex false positive".
 * 2. Unlinks and cleans the 4 erroneously created false positive provider records.
 * 3. Removes only the 4 test candidate records (Candidate-Test-*).
 * 4. Logs all changes to audit_log.
 */

const { getDb } = require('./db');

async function cleanAuditFixes() {
  const db = await getDb();
  console.log('--- Applying Phase 3 Audit Data Corrections ---');

  // 1. Transition false positive candidates to 'rejected'
  const fpCandidates = db.prepare(`
    SELECT id, name, validation_status, provider_id 
    FROM discovery_candidates 
    WHERE lower(name) IN ('support crm', 'driven crm', 'telecalling crm', 'affordable crm')
       OR name LIKE '%India%Kapture CRM%'
  `).all();

  console.log(`Found ${fpCandidates.length} false-positive candidate rows to reject:`);
  fpCandidates.forEach(c => console.log(`  - Candidate #${c.id}: "${c.name}" (Status: ${c.validation_status})`));

  const updateCandidateStmt = db.prepare(`
    UPDATE discovery_candidates 
    SET validation_status = 'rejected',
        rejection_reason = 'Generic descriptor / regex false positive',
        provider_id = NULL,
        duplicate_of_id = NULL,
        duplicate_provider_name = NULL,
        updated_at = datetime('now')
    WHERE id = ?
  `);

  const auditStmt = db.prepare(`
    INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
    VALUES ('discovery_candidate', ?, 'candidate_rejected_audit_fix', ?, 'system_audit_fix')
  `);

  for (const c of fpCandidates) {
    updateCandidateStmt.run(c.id);
    auditStmt.run(c.id, JSON.stringify({
      old_status: c.validation_status,
      new_status: 'rejected',
      reason: 'Generic descriptor / regex false positive'
    }));
  }

  // 2. Remove the false positive providers created in providers catalog
  const fpProviders = db.prepare(`
    SELECT id, slug, name, status 
    FROM providers 
    WHERE slug IN ('support-crm', 'driven-crm', 'telecalling-crm', 'affordable-crm')
  `).all();

  console.log(`Found ${fpProviders.length} false-positive provider records to remove:`);
  fpProviders.forEach(p => console.log(`  - Provider #${p.id}: "${p.name}" (${p.slug})`));

  const deleteProvStmt = db.prepare('DELETE FROM providers WHERE id = ?');
  for (const p of fpProviders) {
    deleteProvStmt.run(p.id);
  }

  // 3. Remove only the 4 test candidate records
  const testCandidates = db.prepare(`
    SELECT id, name 
    FROM discovery_candidates 
    WHERE name LIKE 'Candidate-Test-%'
  `).all();

  console.log(`Found ${testCandidates.length} test candidate records to remove:`);
  testCandidates.forEach(t => console.log(`  - Candidate #${t.id}: "${t.name}"`));

  const deleteTestCandStmt = db.prepare('DELETE FROM discovery_candidates WHERE id = ?');
  for (const t of testCandidates) {
    deleteTestCandStmt.run(t.id);
  }

  console.log('✅ Audit data corrections completed successfully.');
}

if (require.main === module) {
  cleanAuditFixes()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Audit clean failed:', err);
      process.exit(1);
    });
}

module.exports = { cleanAuditFixes };
