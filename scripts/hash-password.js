#!/usr/bin/env node
'use strict';

/**
 * scripts/hash-password.js
 * CLI utility to generate secure scrypt password hashes for AI Atlas India Admin.
 *
 * Usage:
 *   node scripts/hash-password.js <password>
 */

const { hashPassword } = require('../src/review/auth');

const password = process.argv[2];

if (!password) {
  console.error('\nUsage: node scripts/hash-password.js <your-password>\n');
  console.error('Example:');
  console.error('  node scripts/hash-password.js "CorrectHorseBatteryStaple!2026"\n');
  process.exit(1);
}

const hash = hashPassword(password);

console.log('\n======================================================');
console.log('  AI Atlas India — Admin Password Hash Generator');
console.log('======================================================\n');
console.log('Algorithm: scrypt (N=16384, r=8, p=1, 64-byte key)');
console.log(`Generated Hash: ${hash}\n`);
console.log('To configure admin authentication, set these environment variables:');
console.log('------------------------------------------------------');
console.log('ADMIN_USERNAME=admin');
console.log(`ADMIN_PASSWORD_HASH=${hash}`);
console.log('------------------------------------------------------\n');
console.log('For local development, add to .env.');
console.log('For production (e.g. Render), set in Environment Variables dashboard.\n');
