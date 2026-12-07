#!/usr/bin/env bun
/**
 * WeChat iLink bot login CLI.
 *
 *   bun run src/gateway/weixin/cli-login.ts          # show QR, scan to connect
 *   bun run src/gateway/weixin/cli-login.ts status   # show current account
 *   bun run src/gateway/weixin/cli-login.ts clear     # disconnect / forget token
 *
 * After a successful login the bot_token is saved to ~/.neoclaw/weixin/account.json
 * (mode 0600). Restart NeoClaw to start the WeChat gateway.
 */

import { startLogin, waitForLogin } from './login.js';
import { loadAccount, saveAccount, clearAccount, DEFAULT_BASE_URL } from './accounts.js';

const arg = process.argv[2];

if (arg === 'clear') {
  clearAccount();
  console.log('WeChat account cleared.');
  process.exit(0);
}

if (arg === 'status') {
  const existing = loadAccount();
  if (existing) {
    console.log('Connected:');
    console.log(`  User ID:   ${existing.userId || 'unknown'}`);
    console.log(`  Base URL:  ${existing.baseUrl}`);
    console.log(`  Since:     ${existing.savedAt}`);
  } else {
    console.log('Not connected. Run this script with no arguments to log in.');
  }
  process.exit(0);
}

const existing = loadAccount();
if (existing) {
  console.log('Already connected:');
  console.log(`  User ID: ${existing.userId || 'unknown'}`);
  console.log(`  Since:   ${existing.savedAt}`);
  console.log('\nRun with "clear" to disconnect, then log in again. Restart NeoClaw to apply.');
  process.exit(0);
}

console.log('Starting WeChat QR login...\n');
const qr = await startLogin(DEFAULT_BASE_URL);
console.log('\nScan the QR code above with WeChat (手机微信扫码并在手机上确认).');
if (qr.qrcodeUrl) console.log(`If it does not render, encode this string as a QR:\n${qr.qrcodeUrl}\n`);

const result = await waitForLogin({ qrcodeId: qr.qrcodeId, apiBaseUrl: DEFAULT_BASE_URL });

if (result.connected && result.token) {
  saveAccount({
    token: result.token,
    baseUrl: result.baseUrl || DEFAULT_BASE_URL,
    userId: result.userId,
    savedAt: new Date().toISOString(),
  });
  console.log('\n✅ Connected successfully!');
  console.log(`  User ID:  ${result.userId}`);
  console.log(`  Base URL: ${result.baseUrl || DEFAULT_BASE_URL}`);
  console.log('\nNext: add your WeChat user_id to config.json weixin.allowedUserIds, then /restart NeoClaw.');
} else {
  console.log(`\n❌ Login failed: ${result.message}`);
  process.exit(1);
}
