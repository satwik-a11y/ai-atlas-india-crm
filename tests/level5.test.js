'use strict';

/**
 * tests/level5.test.js
 * Level 5: Social Media Integration Tests.
 * Tests Bluesky integration via Node CLI, schema enforcement,
 * mock fallbacks, automated post queue trigger on publish, and safety rules.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { getDb, resetDb } = require('../src/db/db');

const PYTHON_EXECUTABLE = [
  'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
  process.env.PYTHON_PATH,
  'python'
].find(p => p && fs.existsSync(p)) || 'python';

describe('Level 5: Social Media Integration', () => {
  let db;

  beforeAll(async () => {
    db = await getDb();
  });

  afterAll(async () => {
    // Clean up social queue to avoid test pollution
    try {
      db.prepare("DELETE FROM social_queue WHERE post_type = 'post' AND text LIKE '%[TEST]%'").run();
    } catch (_) {}
  });

  test('Database schema includes social_queue with required status & threading columns', () => {
    const tableInfo = db.prepare("PRAGMA table_info(social_queue)").all();
    const columns = tableInfo.map(c => c.name);

    expect(columns).toContain('id');
    expect(columns).toContain('question_id');
    expect(columns).toContain('post_type');
    expect(columns).toContain('text');
    expect(columns).toContain('target_handle');
    expect(columns).toContain('target_uri');
    expect(columns).toContain('target_cid');
    expect(columns).toContain('root_uri');
    expect(columns).toContain('root_cid');
    expect(columns).toContain('status');
    expect(columns).toContain('approved_by');
    expect(columns).toContain('approved_at');
  });

  test('CLI can invoke Python social engine in mock mode', () => {
    const cliScript = path.resolve(__dirname, '../src/cli.js');
    const result = spawnSync('node', [cliScript, 'social', 'list-pending-replies'], {
      encoding: 'utf8',
      env: { ...process.env, BLUESKY_HANDLE: '', BLUESKY_APP_PASSWORD: '' }
    });

    expect(result.status).toBe(0);
    // Should return JSON list
    expect(result.stdout).toContain('[');
  });

  test('CLI purge command executes cleanly and reports 0 or more purged items', () => {
    const cliScript = path.resolve(__dirname, '../src/cli.js');
    const result = spawnSync('node', [cliScript, 'social', 'purge'], {
      encoding: 'utf8',
      env: process.env
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Purged');
  });

  test('Engine generates post and prevents duplicate queueing for the same question', () => {
    const socialScript = path.resolve(__dirname, '../engine/social.py');
    
    // First queue-post for question #1 (seeded in data/atlas.db)
    const res1 = spawnSync(PYTHON_EXECUTABLE, [socialScript, 'queue-post', '1'], {
      encoding: 'utf8',
      env: process.env
    });
    expect(res1.status).toBe(0);
    const output1 = JSON.parse(res1.stdout.slice(res1.stdout.indexOf('{')));
    expect(output1.ok).toBe(true);
    expect(output1.char_count).toBeLessThanOrEqual(300);

    // Second queue-post for question #1 should be blocked as duplicate
    const res2 = spawnSync(PYTHON_EXECUTABLE, [socialScript, 'queue-post', '1'], {
      encoding: 'utf8',
      env: process.env
    });
    expect(res2.status).toBe(0);
    const output2 = JSON.parse(res2.stdout.slice(res2.stdout.indexOf('{')));
    expect(output2.ok).toBe(false);
    expect(output2.reason).toBe('duplicate_prevented');
  });

  test('Replies are queued as pending_approval and never sent automatically', async () => {
    const socialScript = path.resolve(__dirname, '../engine/social.py');

    // Fetch mentions in mock mode
    const fetchRes = spawnSync(PYTHON_EXECUTABLE, [socialScript, 'fetch-mentions'], {
      encoding: 'utf8',
      env: { ...process.env, BLUESKY_HANDLE: '', BLUESKY_APP_PASSWORD: '' }
    });
    expect(fetchRes.status).toBe(0);

    // Reload DB from disk since Python wrote to it
    resetDb();
    db = await getDb();

    // Check DB for pending_approval reply
    const pending = db.prepare("SELECT * FROM social_queue WHERE post_type = 'reply' AND status = 'pending_approval'").all();
    expect(pending.length).toBeGreaterThan(0);
    const firstReply = pending[0];
    expect(firstReply.target_handle).toBeTruthy();
    expect(firstReply.target_uri).toBeTruthy();

    // Verify calling send-replies sends 0 because none are approved yet
    const sendRes = spawnSync(PYTHON_EXECUTABLE, [socialScript, 'send-replies'], {
      encoding: 'utf8',
      env: process.env
    });
    expect(sendRes.status).toBe(0);
    expect(sendRes.stdout).toContain('Sent 0 approved reply');

    // Approve the reply explicitly
    const approveRes = spawnSync(PYTHON_EXECUTABLE, [socialScript, 'approve-reply', String(firstReply.id), '--approver', '@editor_test'], {
      encoding: 'utf8',
      env: process.env
    });
    expect(approveRes.status).toBe(0);

    // Now send-replies sends it in mock mode
    const sendApprovedRes = spawnSync(PYTHON_EXECUTABLE, [socialScript, 'send-replies'], {
      encoding: 'utf8',
      env: process.env
    });
    expect(sendApprovedRes.status).toBe(0);
    expect(sendApprovedRes.stdout).toContain('Sent 1 approved reply');
  });

  test('Strict safety methods reject automated follows, likes, reposts, and DMs', () => {
    const pyCode = `
from engine.social import BlueskySocialEngine
engine = BlueskySocialEngine()
errors = []
for method, args in [('auto_follow', ('user',)), ('auto_like', ('uri',)), ('auto_repost', ('uri',)), ('auto_dm', ('user', 'msg'))]:
    try:
        getattr(engine, method)(*args)
        errors.append(f"{method} did not raise error")
    except NotImplementedError:
        pass
if errors:
    print("FAILED: " + ", ".join(errors))
    exit(1)
else:
    print("ALL_SAFETY_PASSED")
`;
    const checkRes = spawnSync(PYTHON_EXECUTABLE, ['-c', pyCode], {
      encoding: 'utf8',
      env: process.env
    });
    expect(checkRes.status).toBe(0);
    expect(checkRes.stdout).toContain('ALL_SAFETY_PASSED');
  });
});
