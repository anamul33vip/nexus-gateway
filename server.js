/* NEXUS GATEWAY — Phase 1 backend (zero-dependency Node.js, built-ins only)
 *
 * Universal cloud SMS + payment-verification platform.
 * HONEST MECHANISM (same as KBD Auto Verify): there is NO bKash / Nagad /
 * Rocket server API for personal send-money numbers. A payment to a personal
 * number arrives as a received-money SMS on the owner's phone. Verification
 * here = matching a payment request's TrxID + amount + sender + receiver
 * against a real SMS report sent by an authorized gateway device.
 * SMS is evidence, not independent proof of settlement.
 * Statuses: SMS_RECEIVED, SMS_MATCHED, PENDING_REVIEW, PROVIDER_VERIFIED,
 * FAILED, REJECTED, EXPIRED. PROVIDER_VERIFIED is NEVER set in Phase 1 —
 * no provider API exists; it is WAITING FOR EXTERNAL SERVICE.
 *
 * Storage: file JSON under data/ (db.json, ledger.json, audit.json),
 * atomic writes (tmp + rename). PostgreSQL DDL lives in schema.sql;
 * live Postgres is Phase 2 / WAITING FOR EXTERNAL SERVICE.
 * No secrets in code. Passwords: salted SHA-256. Device/app secrets are
 * shown ONCE at creation and stored only as SHA-256 hashes.
 *
 * Run:  node server.js   (PORT env, default 3000; NEXUS_DATA_DIR env)
 */
'use strict';
var http = require('http');
var https = require('https');
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var url = require('url');

var PORT = parseInt(process.env.PORT || '3000', 10);
var DATA_DIR = process.env.NEXUS_DATA_DIR || path.join(__dirname, 'data');
var VERSION = '1.2.0-push';

try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}

/* ---------------- helpers ---------------- */
function uid(p) {
  return (p || 'id') + '_' + Date.now().toString(36) + crypto.randomBytes(6).toString('hex');
}
function nowIso() { return new Date().toISOString(); }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function randHex(n) { return crypto.randomBytes(n).toString('hex'); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function num(v, d) { var n = parseFloat(v); return isNaN(n) ? (d || 0) : n; }
function normPhone(p) {
  var d = String(p || '').replace(/\D/g, '');
  if (d.length > 11) { d = d.slice(-11); }
  return d;
}
function normTrx(s) { return String(s || '').toUpperCase().trim(); }

/* ============ EXTENSION POINT 1 — PAYMENT PROVIDERS ============
 * ALL provider knowledge lives in this one section — nowhere else in
 * server.js may hardcode a provider name, a TrxID shape, or an SMS
 * format. The three pieces, in order:
 *   1. TRX below — one regex per provider (the TrxID shape).
 *   2. validateTrxId() — looks the provider up in TRX; unknown
 *      provider -> { ok:false, reason:'unknown_provider' }.
 *   3. parseSms() — detects the provider from the SMS text and
 *      extracts { provider, amount, trxid, sender_number }.
 * HOW TO ADD A FUTURE PROVIDER (e.g. Upay): (a) add one TRX regex
 * here; (b) add its SMS shape to parseSms() (detect by its sender
 * name / keyword); (c) add its name to the provider allow-lists in
 * the session POST /api/payments and the v1 POST /api/v1/payments
 * (both check the same list — keep them identical); (d) add a row to
 * the panel provider <select> in index.html and one line to API.md.
 * Nothing else changes: matching, flags, wallet credit, webhooks,
 * automation and the v1 contract are all provider-agnostic.
 * TrxID formats — verified from KBD backend (server.js TRX):
 * bKash 10 alphanumeric, Nagad 8 alphanumeric, Rocket 10 digits. */
var TRX = {
  bkash: /^[A-Za-z0-9]{10}$/,
  nagad: /^[A-Za-z0-9]{8}$/,
  rocket: /^[0-9]{10}$/
};
function validateTrxId(provider, trxid) {
  var re = TRX[String(provider || '').toLowerCase()];
  if (!re) { return { ok: false, reason: 'unknown_provider' }; }
  if (!re.test(String(trxid || ''))) { return { ok: false, reason: 'invalid_trxid_format' }; }
  return { ok: true };
}

/* ---------------- SMS parsers (bKash / Nagad / Rocket) ----------------
 * Realistic received-money SMS formats. Amount: "Tk 1,000.00".
 * TrxID: "TrxID 9AB3CD4EFG" / "TrxID: 8X7Y6Z5A". Sender: "from 018...". */
function parseSms(text) {
  var t = String(text || '');
  var low = t.toLowerCase();
  var provider = null;
  if (low.indexOf('bkash') >= 0) { provider = 'bkash'; }
  else if (low.indexOf('nagad') >= 0) { provider = 'nagad'; }
  else if (low.indexOf('rocket') >= 0 || low.indexOf('dbbl') >= 0 || low.indexOf('dutch-bangla') >= 0) { provider = 'rocket'; }
  var amount = null;
  var am = t.match(/Tk\.?\s*([\d,]+(?:\.\d{1,2})?)/i) || t.match(/BDT\s*([\d,]+(?:\.\d{1,2})?)/i) || t.match(/Rs\.?\s*([\d,]+(?:\.\d{1,2})?)/i);
  if (am) { amount = parseFloat(am[1].replace(/,/g, '')); }
  var trxid = null;
  var tm = t.match(/TrxID\s*:?\s*([A-Za-z0-9]+)/i) || t.match(/TxnID\s*:?\s*([A-Za-z0-9]+)/i) || t.match(/Transaction ID\s*:?\s*([A-Za-z0-9]+)/i);
  if (tm) { trxid = tm[1].toUpperCase(); }
  var sender = null;
  var sm = t.match(/from\s+(\+?880?1[3-9]\d{8}|01[3-9]\d{8})/i);
  if (sm) { sender = normPhone(sm[1]); }
  var type = 'receive';
  if (/cash in/i.test(t)) { type = 'cash_in'; }
  else if (/send money/i.test(t)) { type = 'send_money'; }
  else if (/payment/i.test(t)) { type = 'payment'; }
  return { provider: provider, amount: amount, trxid: trxid, sender_number: sender, type: type, raw_length: t.length };
}

/* ---------------- persistent store (atomic writes) ---------------- */
function emptyDb() {
  return {
    users: [], sessions: [], devices: [], applications: [], api_keys: [],
    webhooks: [], webhook_deliveries: [], sms_events: [], payments: [],
    wallets: [], automation_rules: [], automation_runs: [], notifications: [],
    support_tickets: [], settings: {
      auto_approve: true, auto_reject_invalid: true,
      payment_expiry_minutes: 60, maintenance_mode: false,
      allow_registration: true, default_currency: 'BDT',
      providers: { bkash: true, nagad: true, rocket: true }
    }
  };
}
function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) { return fallback; }
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) { return fallback; }
}
function writeAtomic(file, obj) {
  var tmp = file + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
var db = readJson(path.join(DATA_DIR, 'db.json'), emptyDb());
if (!db.settings) { db.settings = emptyDb().settings; }
['users', 'sessions', 'devices', 'applications', 'api_keys', 'webhooks',
 'webhook_deliveries', 'sms_events', 'payments', 'wallets',
 'automation_rules', 'automation_runs', 'notifications',
 'support_tickets'].forEach(function (k) { if (!Array.isArray(db[k])) { db[k] = []; } });
var ledger = readJson(path.join(DATA_DIR, 'ledger.json'), []);
if (!Array.isArray(ledger)) { ledger = []; }
var auditLog = readJson(path.join(DATA_DIR, 'audit.json'), []);
if (!Array.isArray(auditLog)) { auditLog = []; }
function saveDb() { writeAtomic(path.join(DATA_DIR, 'db.json'), db); }
function saveLedger() { writeAtomic(path.join(DATA_DIR, 'ledger.json'), ledger); }
function saveAudit() { writeAtomic(path.join(DATA_DIR, 'audit.json'), auditLog); }
function saveAll() { saveDb(); saveLedger(); saveAudit(); }

function audit(actorId, action, resource, detail) {
  auditLog.push({ id: uid('aud'), actor_id: actorId || 'system', action: action,
    resource: resource || '', detail: detail || '', created_at: nowIso() });
  if (auditLog.length > 5000) { auditLog = auditLog.slice(-5000); }
  saveAudit();
}
function notify(userId, type, titleBn, titleEn, bodyBn, bodyEn, refId) {
  db.notifications.push({ id: uid('ntf'), user_id: userId, type: type,
    title_bn: titleBn, title_en: titleEn, body_bn: bodyBn || '', body_en: bodyEn || '',
    ref_id: refId || '', read: false, created_at: nowIso() });
}

/* ---------------- roles / permissions ---------------- */
var ROLES = ['master_admin', 'super_admin', 'admin', 'master_user', 'normal_user', 'developer'];
var PERMS = {
  master_admin: ['*'],
  super_admin: ['users.manage', 'devices.manage', 'apps.manage', 'payments.manage', 'api.manage', 'webhooks.manage', 'support.manage', 'analytics.view', 'security.view', 'audit.view'],
  admin: ['support.manage', 'devices.view', 'payments.review', 'apps.view', 'notifications.view', 'reports.view', 'audit.view'],
  master_user: ['own.devices', 'own.apps', 'own.api', 'own.webhooks', 'own.automation', 'own.analytics', 'own.payments'],
  normal_user: ['own.devices', 'own.apps', 'own.payments', 'own.profile', 'own.automation', 'own.api', 'own.webhooks'],
  developer: ['own.apps', 'own.api', 'api.docs', 'own.payments']
};
function can(user, perm) {
  if (!user) { return false; }
  var p = PERMS[user.role] || [];
  return p.indexOf('*') >= 0 || p.indexOf(perm) >= 0;
}
function isPrivileged(user) {
  return user && (user.role === 'master_admin' || user.role === 'super_admin' || user.role === 'admin');
}
function publicUser(u) {
  if (!u) { return null; }
  return { id: u.id, name: u.name, email: u.email, phone: u.phone || '', role: u.role, created_at: u.created_at };
}
function hashPassword(pw, salt) { return sha256(salt + '::' + pw); }
function walletOf(userId) {
  var w = null;
  db.wallets.forEach(function (x) { if (x.user_id === userId) { w = x; } });
  if (!w) {
    w = { id: uid('wal'), user_id: userId, balance: 0, currency: 'BDT', created_at: nowIso(), updated_at: nowIso() };
    db.wallets.push(w);
  }
  return w;
}

/* Idempotent wallet credit — same provider:TrxID can never credit twice. */
function creditWallet(userId, payment) {
  var key = String(payment.provider).toLowerCase() + ':' + normTrx(payment.trxid);
  var existing = null;
  ledger.forEach(function (e) { if (e.idempotency_key === key) { existing = e; } });
  if (existing) { return { credited: false, already: true, entry: existing }; }
  var w = walletOf(userId);
  w.balance = Math.round((num(w.balance, 0) + num(payment.amount, 0)) * 100) / 100;
  w.updated_at = nowIso();
  var entry = { id: uid('led'), user_id: userId, payment_id: payment.id,
    provider: payment.provider, trxid: normTrx(payment.trxid), amount: num(payment.amount, 0),
    type: 'credit', idempotency_key: key, balance_after: w.balance, created_at: nowIso() };
  ledger.push(entry);
  saveLedger();
  return { credited: true, already: false, entry: entry };
}

/* ---------------- diagnostics (Bangla + English) ---------------- */
function diagnosticsFor(p) {
  var d = { payment_id: p.id, provider: p.provider, trxid: p.trxid,
    amount: p.amount, status: p.status, error_code: p.error_code || null,
    module_failed: null, when: p.updated_at || p.created_at,
    can_retry: false, needs_admin_review: false,
    what_bn: '', what_en: '', why_bn: '', why_en: '',
    what_to_do_bn: '', what_to_do_en: '' };
  function set(module, code, bnW, enW, bnY, enY, bnD, enD, retry, admin) {
    d.module_failed = module; d.error_code = code;
    d.what_bn = bnW; d.what_en = enW; d.why_bn = bnY; d.why_en = enY;
    d.what_to_do_bn = bnD; d.what_to_do_en = enD;
    d.can_retry = !!retry; d.needs_admin_review = !!admin;
  }
  if (p.status === 'SMS_MATCHED' && p.credited) {
    set('payment_verification', null,
      'পেমেন্ট মিলেছে এবং ওয়ালেটে টাকা জমা হয়েছে।', 'Payment matched and the wallet was credited.',
      'TrxID, টাকার পরিমাণ, প্রেরক ও প্রাপক — সব SMS-এর সাথে মিলেছে।', 'TrxID, amount, sender and receiver all matched the SMS.',
      'কিছু করতে হবে না।', 'Nothing to do.', false, false);
  } else if (p.status === 'SMS_MATCHED') {
    set('payment_verification', null,
      'SMS মিলেছে, কিন্তু এখনো ম্যানুয়াল অনুমোদনের অপেক্ষায় আছে।', 'SMS matched, awaiting manual approval.',
      'অটো-অ্যাপ্রুভ বন্ধ আছে, তাই টাকা এখনো জমা হয়নি।', 'Auto-approve is off, so the amount has not been credited yet.',
      'অ্যাডমিনের অনুমোদনের অপেক্ষা করুন।', 'Wait for admin approval.', false, true);
  } else if (p.status === 'REJECTED' && p.reject_reason === 'duplicate_trxid') {
    set('payment_verification', 'DUPLICATE_TRXID',
      'এই TrxID আগেই ব্যবহার হয়েছে।', 'This TrxID was already used.',
      'একই TrxID দিয়ে আগেই একটি পেমেন্ট আছে — এক TrxID দিয়ে দুইবার টাকা জমা হয় না।', 'A payment with the same TrxID already exists — one TrxID can never credit twice.',
      'নতুন পেমেন্ট করুন এবং নতুন TrxID দিন।', 'Make a new payment and use the new TrxID.', true, false);
  } else if (p.status === 'REJECTED') {
    set('payment_verification', p.error_code || 'REJECTED',
      'পেমেন্টটি বাতিল করা হয়েছে: ' + (p.reject_reason || ''), 'Payment rejected: ' + (p.reject_reason || ''),
      'TrxID-এর ফরম্যাট ভুল, অথবা কোনো পেমেন্ট পাওয়া যায়নি।', 'TrxID format is wrong, or no payment was found for this TrxID.',
      'TrxID ঠিক করে আবার চেষ্টা করুন।', 'Check the TrxID and try again.', true, false);
  } else if (p.status === 'PENDING_REVIEW' && p.flags && p.flags.amount_mismatch) {
    set('payment_verification', 'AMOUNT_MISMATCH',
      'টাকার পরিমাণ মিলছে না — ম্যানুয়াল রিভিউ দরকার।', 'Amount mismatch — manual review needed.',
      'আপনি ' + p.amount + ' টাকা লিখেছেন, কিন্তু SMS-এ এসেছে ' + p.flags.received_amount + ' টাকা।', 'You entered ' + p.amount + ', but the SMS shows ' + p.flags.received_amount + '.',
      'সঠিক পরিমাণ দিয়ে নতুন পেমেন্ট রিকোয়েস্ট করুন, অথবা সাপোর্টে জানান।', 'Create a new request with the correct amount, or contact support.', true, true);
  } else if (p.status === 'PENDING_REVIEW' && p.flags && p.flags.sender_mismatch) {
    set('payment_verification', 'SENDER_MISMATCH',
      'প্রেরকের নম্বর মিলছে না — ম্যানুয়াল রিভিউ দরকার।', 'Sender number mismatch — manual review needed.',
      'পেমেন্টে দেওয়া নম্বর আর SMS-এর প্রেরকের নম্বর এক নয়।', 'The sender number on the payment differs from the SMS sender.',
      'যে নম্বর থেকে টাকা পাঠিয়েছেন, সেই নম্বরটি ঠিক করে দিন।', 'Enter the exact number you paid from.', true, true);
  } else if (p.status === 'PENDING_REVIEW' && p.flags && p.flags.receiver_mismatch) {
    set('payment_verification', 'RECEIVER_MISMATCH',
      'প্রাপকের নম্বর মিলছে না — ম্যানুয়াল রিভিউ দরকার।', 'Receiver number mismatch — manual review needed.',
      'পেমেন্ট যে নম্বরে পাঠানোর কথা, SMS সেই নম্বরে আসেনি।', 'The SMS was not received on the expected receiver number.',
      'প্রাপকের নম্বর ঠিক আছে কি না যাচাই করুন।', 'Verify the receiver number is correct.', true, true);
  } else if (p.status === 'PENDING_REVIEW') {
    set('sms_listener', 'SMS_NOT_RECEIVED',
      'এখনো কোনো SMS পাওয়া যায়নি — অপেক্ষা করুন।', 'No SMS received yet — please wait.',
      'গেটওয়ে ডিভাইসে এখনো এই TrxID-এর SMS আসেনি, অথবা ডিভাইস অফলাইন।', 'The gateway device has not yet received an SMS for this TrxID, or the device is offline.',
      'কিছুক্ষণ অপেক্ষা করুন। SMS না এলে ডিভাইস অনলাইন আছে কি না দেখুন।', 'Wait a while. If no SMS arrives, check whether the gateway device is online.', true, false);
  } else if (p.status === 'EXPIRED') {
    set('payment_verification', 'EXPIRED',
      'পেমেন্ট রিকোয়েস্টের মেয়াদ শেষ হয়ে গেছে।', 'Payment request expired.',
      'নির্ধারিত সময়ের মধ্যে SMS মেলেনি।', 'No matching SMS arrived within the allowed time.',
      'নতুন পেমেন্ট রিকোয়েস্ট তৈরি করুন।', 'Create a new payment request.', true, false);
  } else if (p.status === 'SMS_RECEIVED') {
    set('sms_listener', null,
      'SMS পাওয়া গেছে, যাচাই চলছে।', 'SMS received, verification in progress.',
      'SMS এসেছে; TrxID ও পরিমাণ মেলানো হচ্ছে।', 'The SMS arrived; TrxID and amount are being matched.',
      'কিছুক্ষণ অপেক্ষা করুন।', 'Wait a short while.', false, false);
  } else if (p.status === 'FAILED') {
    set('payment_verification', 'FAILED',
      'পেমেন্ট যাচাই ব্যর্থ হয়েছে।', 'Payment verification failed.',
      p.fail_reason || 'যাচাইকরণে ত্রুটি হয়েছে।', p.fail_reason || 'Verification error.',
      'আবার চেষ্টা করুন, না হলে সাপোর্টে জানান।', 'Try again, or contact support.', true, true);
  } else {
    set('payment_verification', null,
      'অবস্থা: ' + p.status, 'Status: ' + p.status,
      '—', '—', 'অপেক্ষা করুন।', 'Please wait.', false, false);
  }
  return d;
}

/* ---------------- automation ---------------- */
function evalCondition(cond, ctx) {
  var v = ctx[cond.field];
  var want = cond.value;
  if (cond.operator === 'eq') { return String(v) === String(want); }
  if (cond.operator === 'neq') { return String(v) !== String(want); }
  if (cond.operator === 'gt') { return num(v, 0) > num(want, 0); }
  if (cond.operator === 'lt') { return num(v, 0) < num(want, 0); }
  if (cond.operator === 'contains') { return String(v || '').indexOf(String(want)) >= 0; }
  return false;
}
function runAutomation(event, payment, smsEvent) {
  var ctx = { event: event, provider: payment ? payment.provider : '',
    amount: payment ? payment.amount : 0, status: payment ? payment.status : '',
    trxid: payment ? payment.trxid : '' };
  db.automation_rules.forEach(function (rule) {
    if (!rule.enabled) { return; }
    if (rule.when_event !== event) { return; }
    var ok = true;
    (rule.conditions || []).forEach(function (c) { if (!evalCondition(c, ctx)) { ok = false; } });
    var result = 'skipped_condition';
    if (ok) {
      if (rule.then_action === 'notify' && payment) {
        notify(payment.user_id, 'automation', 'অটোমেশন: ' + rule.name, 'Automation: ' + rule.name,
          'নিয়মটি চলেছে: ' + rule.name, 'Rule executed: ' + rule.name, payment.id);
        result = 'notified';
      } else if (rule.then_action === 'auto_approve' && payment && payment.status === 'SMS_MATCHED' && !payment.credited) {
        var r = creditWallet(payment.user_id, payment);
        if (r.credited) { payment.credited = true; payment.credited_at = nowIso(); result = 'auto_approved_credited'; }
        else { result = 'already_credited'; }
      } else if (rule.then_action === 'flag_review' && payment) {
        payment.status = 'PENDING_REVIEW'; payment.flags = payment.flags || {}; payment.flags.automation_flagged = true;
        result = 'flagged_for_review';
      } else if (rule.then_action === 'webhook' && payment) {
        deliverWebhook(payment.app_id, event, payment);
        result = 'webhook_queued';
      } else { result = 'no_action'; }
    }
    db.automation_runs.push({ id: uid('run'), rule_id: rule.id, rule_name: rule.name,
      event: event, payment_id: payment ? payment.id : '', result: result, created_at: nowIso() });
  });
}

/* ---------------- webhooks (signed HMAC delivery, real HTTP) ---------------- */
function deliverWebhook(appId, event, payment, onlyHook) {
  var hooks = onlyHook ? [onlyHook] : db.webhooks.filter(function (w) { return w.enabled && (!appId || w.app_id === appId) && (w.events.indexOf(event) >= 0 || w.events.indexOf('*') >= 0); });
  hooks.forEach(function (hook) {
    var body = JSON.stringify({ event: event, app_id: appId || null,
      payment: payment ? { id: payment.id, provider: payment.provider, trxid: payment.trxid, amount: payment.amount, status: payment.status } : null,
      sent_at: nowIso() });
    var sig = crypto.createHmac('sha256', hook.secret_hash || '').update(body).digest('hex');
    /* The plain webhook secret is shown once at creation and stored only
     * as SHA-256. Delivery signs with that hash as the HMAC key, so the
     * receiver (who holds the plain secret) can verify by computing
     * HMAC-SHA256( SHA256(secret), body ) — see API.md. */
    var u;
    try { u = url.parse(hook.url); } catch (e) { return; }
    var isHttps = u.protocol === 'https:';
    var lib = isHttps ? https : http;
    var req = lib.request({ hostname: u.hostname, port: u.port || (isHttps ? 443 : 80),
      path: u.path || '/', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Nexus-Signature': 'sha256=' + sig, 'X-Nexus-Event': event },
      timeout: 5000 }, function (resp) {
      db.webhook_deliveries.push({ id: uid('whd'), webhook_id: hook.id, event: event,
        status_code: resp.statusCode, ok: resp.statusCode >= 200 && resp.statusCode < 300,
        error: '', created_at: nowIso() });
      saveDb();
    });
    req.on('timeout', function () { req.destroy(new Error('timeout')); });
    req.on('error', function (err) {
      db.webhook_deliveries.push({ id: uid('whd'), webhook_id: hook.id, event: event,
        status_code: 0, ok: false, error: String(err && err.message || err), created_at: nowIso() });
      saveDb();
    });
    req.end(body);
  });
  return hooks.length;
}

/* ---------------- instant push (v1.2.0) ----------------
 * Server-to-server push to a connected app backend (e.g. KBD), so a
 * match is acted on within seconds instead of waiting for the app's
 * next poll/tick. Configured purely by env, so it survives the
 * ephemeral-disk data wipes that delete panel-registered webhooks:
 *   NEXUS_PUSH_URL    — e.g. https://kbd-esports-backend.onrender.com/nexus/webhook
 *   NEXUS_PUSH_SECRET — shared secret; when set, the push is signed
 *     exactly like a registered webhook (X-Nexus-Signature:
 *     sha256=HMAC-SHA256(SHA256(secret), raw_body)). When unset the
 *     push is sent unsigned — the receiver MUST re-verify the payment
 *     against Nexus with its own API key before acting (KBD does).
 * The push is only a trigger, never a credit decision: Nexus never
 * trusts it, and the receiver never trusts it either. A failed push
 * is logged, never reported as success, and never breaks the request
 * that triggered it — the app's poll/tick remains the safety net. */
function deliverPushEvent(event, payment) {
  var pushUrl = String(process.env.NEXUS_PUSH_URL || '').trim();
  if (!pushUrl) { return 0; }
  var body = JSON.stringify({ event: event, app_id: payment ? payment.app_id : null,
    payment: payment ? { id: payment.id, provider: payment.provider, trxid: payment.trxid,
      amount: payment.amount, status: payment.status, credited: !!payment.credited } : null,
    sent_at: nowIso() });
  var headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
    'X-Nexus-Event': event };
  var secret = String(process.env.NEXUS_PUSH_SECRET || '');
  if (secret) {
    var keyHex = crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
    headers['X-Nexus-Signature'] = 'sha256=' + crypto.createHmac('sha256', keyHex).update(body, 'utf8').digest('hex');
  }
  var u;
  try { u = url.parse(pushUrl); } catch (e) { console.error('[nexus-push] bad NEXUS_PUSH_URL'); return 0; }
  var isHttps = u.protocol === 'https:';
  var lib = isHttps ? https : http;
  var req = lib.request({ hostname: u.hostname, port: u.port || (isHttps ? 443 : 80),
    path: u.path || '/', method: 'POST', headers: headers, timeout: 5000 }, function (resp) {
    if (resp.statusCode < 200 || resp.statusCode >= 300) {
      console.error('[nexus-push] ' + event + ' -> ' + pushUrl + ' HTTP ' + resp.statusCode);
    }
    resp.resume();
  });
  req.on('timeout', function () { try { req.destroy(new Error('timeout')); } catch (e) {} console.error('[nexus-push] ' + event + ' timeout'); });
  req.on('error', function (err) { console.error('[nexus-push] ' + event + ' error: ' + String(err && err.message || err)); });
  req.end(body);
  return 1;
}

/* Fire BOTH push channels for one payment event: panel-registered
 * webhooks (if any) AND the env-configured app-backend push. One call
 * site per transition, so no event is ever fired twice on one channel
 * or silently dropped on the other. */
function notifyPaymentEvent(event, payment) {
  if (!payment) { return; }
  deliverWebhook(payment.app_id, event, payment);
  deliverPushEvent(event, payment);
}

module.exports = { parseSms: parseSms, validateTrxId: validateTrxId, normPhone: normPhone, TRX: TRX, emptyDb: emptyDb };

/* ---------------- HTTP plumbing ---------------- */
var RATE = {};
function rateOk(ip, limit) {
  var now = Date.now();
  var k = ip;
  if (!RATE[k] || now - RATE[k].start > 60000) { RATE[k] = { start: now, n: 0 }; }
  RATE[k].n++;
  return RATE[k].n <= limit;
}
function send(res, code, obj) {
  var body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-Device-Token',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS' });
  res.end(body);
}
function ok(res, obj) { obj.ok = true; send(res, 200, obj); }
function err(res, code, error, extra) {
  var o = { ok: false, error: error };
  if (extra) { for (var k in extra) { o[k] = extra[k]; } }
  send(res, code, o);
}
function readBody(req) {
  return new Promise(function (resolve) {
    var chunks = [];
    req.on('data', function (c) { chunks.push(c); if (Buffer.concat(chunks).length > 1000000) { req.destroy(); } });
    req.on('end', function () {
      var s = Buffer.concat(chunks).toString('utf8');
      if (!s) { return resolve({}); }
      try { resolve(JSON.parse(s)); } catch (e) { resolve({ _parse_error: true }); }
    });
    req.on('error', function () { resolve({}); });
  });
}
function authUser(req) {
  var h = req.headers.authorization || '';
  var tok = '';
  if (h.indexOf('Bearer ') === 0) { tok = h.slice(7).trim(); }
  if (!tok) { return null; }
  var sess = null;
  db.sessions.forEach(function (s) { if (s.token === tok) { sess = s; } });
  if (!sess) { return null; }
  if (Date.parse(sess.expires_at) < Date.now()) { return null; }
  var user = null;
  db.users.forEach(function (u) { if (u.id === sess.user_id) { user = u; } });
  if (!user) { return null; }
  sess.last_seen = nowIso();
  return { user: user, session: sess };
}
function deviceByToken(req) {
  var tok = req.headers['x-device-token'] || '';
  if (!tok && req.headers.authorization && req.headers.authorization.indexOf('Bearer ') === 0) {
    tok = req.headers.authorization.slice(7).trim();
  }
  if (!tok) { return null; }
  var dev = null;
  db.devices.forEach(function (d) { if (d.token_hash && d.token_hash === sha256(tok) && d.status !== 'revoked') { dev = d; } });
  return dev;
}
function appByApiKey(req) {
  var key = req.headers['x-api-key'] || '';
  if (!key) { return null; }
  var rec = null;
  db.api_keys.forEach(function (k) { if (k.key_hash === sha256(key) && !k.revoked) { rec = k; } });
  if (!rec) { return null; }
  var app = null;
  db.applications.forEach(function (a) { if (a.id === rec.app_id) { app = a; } });
  return { key: rec, app: app };
}
function findUser(id) { var f = null; db.users.forEach(function (u) { if (u.id === id) { f = u; } }); return f; }
function findPayment(id) { var f = null; db.payments.forEach(function (p) { if (p.id === id) { f = p; } }); return f; }

/* ============ EXTENSION POINT 2 — PAYMENT STATUS MACHINE ============
 * Statuses (the full set — never invent a new one without adding it
 * here and to the panel badge() colours): PENDING_REVIEW (created,
 * waiting for an SMS), SMS_MATCHED (SMS matched + wallet credited),
 * REJECTED (bad TrxID format / duplicate TrxID / manual reject),
 * EXPIRED (pending past payment_expiry_minutes, set by the sweep).
 * Transitions live in exactly two functions: attemptMatch() below
 * (PENDING_REVIEW -> SMS_MATCHED, or flags on mismatch — it NEVER
 * credits on a mismatch) and matchExistingSms() (same logic, run when
 * a payment is created after its SMS already arrived). The wallet
 * credit logic lives in exactly one function — creditWallet() with
 * ledger idempotency key provider:TRXID (one credit ever per TrxID). The
 * v1 verify endpoint answers "credited?" from this state, and the v1
 * GET exposes status + flags + reject_reason. HOW TO EXTEND: a new
 * status needs a transition here, a badge colour in index.html, and
 * a line in API.md — never a second credit path. */
function attemptMatch(payment, sms) {
  if (!payment || !sms || !sms.trxid) { return null; }
  if (String(payment.provider).toLowerCase() !== String(sms.provider || '').toLowerCase()) { return null; }
  if (normTrx(payment.trxid) !== normTrx(sms.trxid)) { return null; }
  if (payment.status === 'REJECTED' || payment.status === 'EXPIRED') { return null; }
  if (payment.credited) { payment.status = 'SMS_MATCHED'; return payment; }
  var flags = payment.flags || {};
  if (sms.amount !== null && num(sms.amount, -1) !== num(payment.amount, -2)) {
    payment.status = 'PENDING_REVIEW';
    payment.flags = flags; flags.amount_mismatch = true;
    flags.expected_amount = num(payment.amount, 0); flags.received_amount = num(sms.amount, 0);
    payment.error_code = 'AMOUNT_MISMATCH';
    return payment;
  }
  var paySender = normPhone(payment.sender_number || '');
  var smsSender = normPhone(sms.sender_number || '');
  if (paySender && smsSender && paySender !== smsSender) {
    payment.status = 'PENDING_REVIEW';
    payment.flags = flags; flags.sender_mismatch = true;
    flags.expected_sender = payment.sender_number; flags.received_sender = sms.sender_number;
    payment.error_code = 'SENDER_MISMATCH';
    return payment;
  }
  var payRecv = normPhone(payment.receiver_account || '');
  var smsRecv = normPhone(sms.receiver_account || '');
  if (payRecv && smsRecv && payRecv !== smsRecv) {
    payment.status = 'PENDING_REVIEW';
    payment.flags = flags; flags.receiver_mismatch = true;
    payment.error_code = 'RECEIVER_MISMATCH';
    return payment;
  }
  payment.status = 'SMS_MATCHED';
  payment.sms_event_id = sms.id || payment.sms_event_id || '';
  payment.error_code = null;
  if (db.settings.auto_approve) {
    var r = creditWallet(payment.user_id, payment);
    if (r.credited) {
      payment.credited = true; payment.credited_at = nowIso();
      payment.verification_method = 'sms_match';
    }
  }
  return payment;
}
function matchExistingSms(payment) {
  var best = null;
  db.sms_events.forEach(function (s) {
    if (s.user_id === payment.user_id && s.parsed && normTrx(s.parsed.trxid) === normTrx(payment.trxid) &&
      String(s.parsed.provider || '').toLowerCase() === String(payment.provider).toLowerCase()) { best = s; }
  });
  if (!best) { return null; }
  var sms = clone(best.parsed); sms.id = best.id;
  return attemptMatch(payment, sms);
}

/* ---------------- routing ---------------- */
function route(req, res, body) {
  var parsed = url.parse(req.url, true);
  var pathname = parsed.pathname || '/';
  var q = parsed.query || {};
  var method = req.method;
  var ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  if (!rateOk(ip, 300)) { return err(res, 429, 'rate_limited'); }
  if (method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-Device-Token', 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS' }); return res.end(); }

  /* Static frontend */
  if ((method === 'GET' && pathname === '/') || pathname === '/index.html') {
    try {
      var html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    } catch (e) { return err(res, 500, 'frontend_missing'); }
  }
  if (method === 'GET' && pathname === '/health') {
    return ok(res, { status: 'ok', version: VERSION, time: nowIso(),
      counts: { users: db.users.length, devices: db.devices.length, payments: db.payments.length, sms_events: db.sms_events.length } });
  }
  if (method === 'GET' && pathname === '/api/version') {
    return ok(res, { version: VERSION, provider_verification: 'WAITING FOR EXTERNAL SERVICE — no bKash/Nagad/Rocket API for personal numbers',
      postgres: 'IMPLEMENTED BUT NOT CONFIGURED — schema.sql only, file JSON is live in Phase 1',
      android_app: 'NOT YET IMPLEMENTED — Phase 2' });
  }
  if (body && body._parse_error) { return err(res, 400, 'invalid_json'); }

  /* Maintenance mode (master_admin bypasses) */
  var au0 = authUser(req);
  if (db.settings.maintenance_mode && pathname.indexOf('/api/') === 0 &&
      pathname !== '/api/auth/login' && pathname !== '/health' &&
      !(au0 && au0.user.role === 'master_admin')) {
    return err(res, 503, 'maintenance_mode');
  }

  /* ---------- AUTH ---------- */
  if (method === 'POST' && pathname === '/api/auth/register') {
    if (!db.settings.allow_registration && db.users.length > 0) { return err(res, 403, 'registration_disabled'); }
    var name = String(body.name || '').trim();
    var email = String(body.email || '').toLowerCase().trim();
    var pw = String(body.password || '');
    var phone = String(body.phone || '').trim();
    if (!name || !email || email.indexOf('@') < 0 || pw.length < 6) { return err(res, 400, 'invalid_registration'); }
    var dup = null; db.users.forEach(function (u) { if (u.email === email) { dup = u; } });
    if (dup) { return err(res, 409, 'email_exists'); }
    var role = 'normal_user';
    if (db.users.length === 0) { role = 'master_admin'; } /* first account owns the platform */
    var salt = randHex(8);
    var u = { id: uid('usr'), name: name, email: email, phone: phone, role: role,
      password_hash: hashPassword(pw, salt), salt: salt, created_at: nowIso() };
    db.users.push(u); walletOf(u.id);
    audit(u.id, 'auth.register', 'users/' + u.id, 'registered as ' + role);
    saveDb();
    return ok(res, { user: publicUser(u), first_account_is_master_admin: db.users.length === 1 });
  }
  if (method === 'POST' && pathname === '/api/auth/login') {
    var em = String(body.email || '').toLowerCase().trim();
    var pw2 = String(body.password || '');
    var found = null; db.users.forEach(function (x) { if (x.email === em) { found = x; } });
    if (!found || hashPassword(pw2, found.salt) !== found.password_hash) {
      audit('unknown', 'auth.login_failed', 'users', 'failed login for ' + em);
      return err(res, 401, 'invalid_credentials');
    }
    var tok = randHex(24);
    var sess = { id: uid('ses'), user_id: found.id, token: tok,
      created_at: nowIso(), expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      user_agent: String(req.headers['user-agent'] || ''), last_seen: nowIso() };
    db.sessions.push(sess);
    audit(found.id, 'auth.login', 'sessions/' + sess.id, 'login ok');
    saveDb();
    return ok(res, { token: tok, user: publicUser(found), session_id: sess.id });
  }
  if (method === 'POST' && pathname === '/api/auth/logout') {
    var auL = authUser(req);
    if (!auL) { return err(res, 401, 'unauthorized'); }
    db.sessions = db.sessions.filter(function (s) { return s.id !== auL.session.id; });
    saveDb(); return ok(res, { logged_out: true });
  }
  if (method === 'GET' && pathname === '/api/auth/me') {
    var auM = authUser(req);
    if (!auM) { return err(res, 401, 'unauthorized'); }
    return ok(res, { user: publicUser(auM.user), wallet: walletOf(auM.user.id) });
  }
  if (method === 'POST' && pathname === '/api/auth/change-password') {
    var auC = authUser(req);
    if (!auC) { return err(res, 401, 'unauthorized'); }
    if (hashPassword(String(body.current_password || ''), auC.user.salt) !== auC.user.password_hash) { return err(res, 401, 'wrong_current_password'); }
    if (String(body.new_password || '').length < 6) { return err(res, 400, 'password_too_short'); }
    var s2 = randHex(8);
    auC.user.salt = s2; auC.user.password_hash = hashPassword(String(body.new_password), s2);
    audit(auC.user.id, 'auth.change_password', 'users/' + auC.user.id, 'password changed');
    saveDb(); return ok(res, { changed: true });
  }
  if (method === 'GET' && pathname === '/api/auth/sessions') {
    var auS = authUser(req);
    if (!auS) { return err(res, 401, 'unauthorized'); }
    var list = db.sessions.filter(function (s) { return s.user_id === auS.user.id; })
      .map(function (s) { return { id: s.id, created_at: s.created_at, expires_at: s.expires_at, last_seen: s.last_seen, user_agent: s.user_agent, current: s.id === auS.session.id }; });
    return ok(res, { sessions: list });
  }
  if (method === 'DELETE' && pathname.indexOf('/api/auth/sessions/') === 0) {
    var auD = authUser(req);
    if (!auD) { return err(res, 401, 'unauthorized'); }
    var sid = pathname.split('/')[4];
    db.sessions = db.sessions.filter(function (s) { return !(s.id === sid && s.user_id === auD.user.id); });
    saveDb(); return ok(res, { revoked: true });
  }
  if (method === 'GET' && pathname === '/api/security/2fa') {
    var au2 = authUser(req);
    if (!au2) { return err(res, 401, 'unauthorized'); }
    return ok(res, { enabled: false, status: 'NOT YET IMPLEMENTED', note_bn: 'দুই ধাপে যাচাইকরণ এখনো তৈরি হয়নি।', note_en: 'Two-factor authentication is not yet implemented.' });
  }

  /* All routes below need a session, unless noted (device / api-key). */
  function needAuth() {
    var a = authUser(req);
    if (!a) { err(res, 401, 'unauthorized'); return null; }
    return a;
  }

  /* ---------- ADMIN: users ---------- */
  if (method === 'POST' && pathname === '/api/admin/users') {
    var aU = needAuth(); if (!aU) { return; }
    if (!can(aU.user, 'users.manage')) { return err(res, 403, 'forbidden'); }
    var rRole = String(body.role || 'normal_user');
    if (ROLES.indexOf(rRole) < 0) { return err(res, 400, 'invalid_role'); }
    if (rRole === 'master_admin' && aU.user.role !== 'master_admin') { return err(res, 403, 'only_master_admin_can_create_master_admin'); }
    if (rRole === 'super_admin' && aU.user.role !== 'master_admin') { return err(res, 403, 'only_master_admin_can_create_super_admin'); }
    var em2 = String(body.email || '').toLowerCase().trim();
    var dup2 = null; db.users.forEach(function (x) { if (x.email === em2) { dup2 = x; } });
    if (dup2 || !em2 || String(body.password || '').length < 6) { return err(res, 400, 'invalid_user'); }
    var salt3 = randHex(8);
    var nu = { id: uid('usr'), name: String(body.name || '').trim(), email: em2, phone: String(body.phone || '').trim(),
      role: rRole, password_hash: hashPassword(String(body.password), salt3), salt: salt3, created_at: nowIso() };
    db.users.push(nu); walletOf(nu.id);
    audit(aU.user.id, 'admin.create_user', 'users/' + nu.id, 'created ' + em2 + ' as ' + rRole);
    saveDb(); return ok(res, { user: publicUser(nu) });
  }
  if (method === 'GET' && pathname === '/api/admin/users') {
    var aL = needAuth(); if (!aL) { return; }
    if (!can(aL.user, 'users.manage') && !can(aL.user, 'support.manage')) { return err(res, 403, 'forbidden'); }
    return ok(res, { users: db.users.map(publicUser) });
  }
  if (method === 'GET' && pathname === '/api/admin/audit') {
    var aA = needAuth(); if (!aA) { return; }
    if (!can(aA.user, 'audit.view')) { return err(res, 403, 'forbidden'); }
    var lim = parseInt(q.limit || '100', 10);
    return ok(res, { audit: auditLog.slice(-lim).reverse() });
  }
  if (method === 'GET' && pathname === '/api/admin/settings') {
    var aG = needAuth(); if (!aG) { return; }
    if (aG.user.role !== 'master_admin') { return err(res, 403, 'forbidden'); }
    return ok(res, { settings: db.settings });
  }
  if (method === 'PUT' && pathname === '/api/admin/settings') {
    var aP = needAuth(); if (!aP) { return; }
    if (aP.user.role !== 'master_admin') { return err(res, 403, 'forbidden'); }
    if (body.auto_approve !== undefined) { db.settings.auto_approve = !!body.auto_approve; }
    if (body.payment_expiry_minutes !== undefined) { db.settings.payment_expiry_minutes = parseInt(body.payment_expiry_minutes, 10) || 60; }
    if (body.maintenance_mode !== undefined) { db.settings.maintenance_mode = !!body.maintenance_mode; }
    if (body.allow_registration !== undefined) { db.settings.allow_registration = !!body.allow_registration; }
    audit(aP.user.id, 'admin.update_settings', 'settings', 'settings updated');
    saveDb(); return ok(res, { settings: db.settings });
  }
  if (method === 'POST' && pathname === '/api/admin/payments/sweep') {
    var aSw = needAuth(); if (!aSw) { return; }
    if (!can(aSw.user, 'payments.manage') && !can(aSw.user, 'payments.review')) { return err(res, 403, 'forbidden'); }
    var expMs = num(db.settings.payment_expiry_minutes, 60) * 60000;
    var n = 0;
    db.payments.forEach(function (p) {
      if (p.status === 'PENDING_REVIEW' && !p.credited && Date.now() - Date.parse(p.created_at) > expMs) {
        p.status = 'EXPIRED'; p.updated_at = nowIso(); n++;
      }
    });
    audit(aSw.user.id, 'admin.sweep_expired', 'payments', n + ' payment(s) expired');
    saveDb(); return ok(res, { expired: n });
  }

  /* ---------- ANALYTICS (computed from real data only) ---------- */
  if (method === 'GET' && pathname === '/api/analytics') {
    var aAn = needAuth(); if (!aAn) { return; }
    var priv = isPrivileged(aAn.user);
    function scope(arr) { return priv ? arr : arr.filter(function (x) { return x.user_id === aAn.user.id; }); }
    var pays = scope(db.payments);
    var smsE = scope(db.sms_events);
    function count(arr, fn) { var c = 0; arr.forEach(function (x) { if (fn(x)) { c++; } }); return c; }
    return ok(res, { analytics: {
      total_users: priv ? db.users.length : 1,
      total_devices: scope(db.devices).length,
      total_apps: scope(db.applications).length,
      sms_received: smsE.length,
      sms_matched: count(pays, function (p) { return p.status === 'SMS_MATCHED'; }),
      payments_total: pays.length,
      payments_verified: count(pays, function (p) { return p.credited; }),
      payments_failed: count(pays, function (p) { return p.status === 'REJECTED' || p.status === 'FAILED'; }),
      payments_pending: count(pays, function (p) { return p.status === 'PENDING_REVIEW'; }),
      wallet_balance: num(walletOf(aAn.user.id).balance, 0),
      webhook_deliveries: db.webhook_deliveries.length,
      webhook_ok: count(db.webhook_deliveries, function (w) { return w.ok; })
    } });
  }

  /* ---------- DEVICES ---------- */
  if (method === 'POST' && pathname === '/api/devices') {
    var aD = needAuth(); if (!aD) { return; }
    var secret = randHex(16);
    var dev = { id: uid('dev'), user_id: aD.user.id, name: String(body.name || 'Gateway Phone'),
      phone: String(body.phone || ''), model: String(body.model || ''),
      status: 'pending', secret_hash: sha256(secret), token_hash: '',
      created_at: nowIso(), last_seen: '', last_sync: '' };
    db.devices.push(dev);
    audit(aD.user.id, 'device.register', 'devices/' + dev.id, 'device registered: ' + dev.name);
    saveDb();
    var devPublic = clone(dev); delete devPublic.secret_hash; delete devPublic.token_hash;
    return ok(res, { device: devPublic, device_secret: secret, note: 'Save this secret now — it is shown only once. Use it to pair the device.' });
  }
  if (method === 'GET' && pathname === '/api/devices') {
    var aDl = needAuth(); if (!aDl) { return; }
    var devs = isPrivileged(aDl.user) ? db.devices : db.devices.filter(function (d) { return d.user_id === aDl.user.id; });
    return ok(res, { devices: devs.map(function (d) { var c = clone(d); delete c.secret_hash; delete c.token_hash; return c; }) });
  }
  if (method === 'POST' && pathname.indexOf('/api/devices/') === 0 && pathname.endsWith('/pair')) {
    var aPr = needAuth(); if (!aPr) { return; }
    var did = pathname.split('/')[3];
    var dv = null; db.devices.forEach(function (x) { if (x.id === did) { dv = x; } });
    if (!dv) { return err(res, 404, 'device_not_found'); }
    if (dv.user_id !== aPr.user.id && !isPrivileged(aPr.user)) { return err(res, 403, 'forbidden'); }
    if (dv.status === 'revoked') { return err(res, 403, 'device_revoked'); }
    if (sha256(String(body.device_secret || '')) !== dv.secret_hash) { return err(res, 401, 'invalid_device_secret'); }
    var dtok = randHex(24);
    dv.token_hash = sha256(dtok); dv.status = 'online'; dv.last_seen = nowIso();
    audit(aPr.user.id, 'device.pair', 'devices/' + dv.id, 'device paired');
    saveDb();
    return ok(res, { device_token: dtok, note: 'Store this token on the device. It is shown only once.' });
  }
  if (method === 'POST' && pathname.indexOf('/api/devices/') === 0 && pathname.endsWith('/heartbeat')) {
    var devHb = deviceByToken(req);
    var aHb = devHb ? null : needAuth();
    var target = devHb;
    if (!target) {
      if (!aHb) { return; }
      var hid = pathname.split('/')[3];
      db.devices.forEach(function (x) { if (x.id === hid) { target = x; } });
      if (!target || (target.user_id !== aHb.user.id && !isPrivileged(aHb.user))) { return err(res, 403, 'forbidden'); }
    }
    target.last_seen = nowIso(); target.status = 'online';
    saveDb(); return ok(res, { device_id: target.id, status: 'online', last_seen: target.last_seen });
  }
  if (method === 'POST' && pathname.indexOf('/api/devices/') === 0 && pathname.endsWith('/revoke')) {
    var aRv = needAuth(); if (!aRv) { return; }
    var rid = pathname.split('/')[3];
    var rv = null; db.devices.forEach(function (x) { if (x.id === rid) { rv = x; } });
    if (!rv) { return err(res, 404, 'device_not_found'); }
    if (rv.user_id !== aRv.user.id && !isPrivileged(aRv.user)) { return err(res, 403, 'forbidden'); }
    rv.status = 'revoked'; rv.token_hash = '';
    audit(aRv.user.id, 'device.revoke', 'devices/' + rv.id, 'device revoked');
    saveDb(); return ok(res, { revoked: true });
  }

  /* ---------- APPLICATIONS + API KEYS ---------- */
  if (method === 'POST' && pathname === '/api/apps') {
    var aAp = needAuth(); if (!aAp) { return; }
    var key = 'nx_' + randHex(16);
    var app = { id: uid('app'), user_id: aAp.user.id, name: String(body.name || 'My App'),
      type: String(body.type || 'android'), status: 'active', created_at: nowIso() };
    db.applications.push(app);
    db.api_keys.push({ id: uid('key'), app_id: app.id, user_id: aAp.user.id, name: app.name + ' key',
      key_hash: sha256(key), prefix: key.slice(0, 7), revoked: false, created_at: nowIso() });
    audit(aAp.user.id, 'app.register', 'apps/' + app.id, 'app registered: ' + app.name);
    saveDb();
    return ok(res, { app: app, api_key: key, note: 'Save this API key now — it is shown only once.' });
  }
  if (method === 'GET' && pathname === '/api/apps') {
    var aAl = needAuth(); if (!aAl) { return; }
    var apps = isPrivileged(aAl.user) ? db.applications : db.applications.filter(function (x) { return x.user_id === aAl.user.id; });
    return ok(res, { apps: apps });
  }
  if (method === 'DELETE' && pathname.indexOf('/api/apps/') === 0) {
    var aAd = needAuth(); if (!aAd) { return; }
    var aid = pathname.split('/')[3];
    var ap = null; db.applications.forEach(function (x) { if (x.id === aid) { ap = x; } });
    if (!ap) { return err(res, 404, 'app_not_found'); }
    if (ap.user_id !== aAd.user.id && !isPrivileged(aAd.user)) { return err(res, 403, 'forbidden'); }
    ap.status = 'revoked';
    db.api_keys.forEach(function (k) { if (k.app_id === aid) { k.revoked = true; } });
    audit(aAd.user.id, 'app.revoke', 'apps/' + aid, 'app revoked');
    saveDb(); return ok(res, { revoked: true });
  }
  if (method === 'POST' && pathname === '/api/api-keys') {
    var aK = needAuth(); if (!aK) { return; }
    var appId = String(body.app_id || '');
    var ap2 = null; db.applications.forEach(function (x) { if (x.id === appId) { ap2 = x; } });
    if (!ap2 || (ap2.user_id !== aK.user.id && !isPrivileged(aK.user))) { return err(res, 404, 'app_not_found'); }
    var k2 = 'nx_' + randHex(16);
    var rec = { id: uid('key'), app_id: appId, user_id: aK.user.id, name: String(body.name || 'API key'),
      key_hash: sha256(k2), prefix: k2.slice(0, 7), revoked: false, created_at: nowIso() };
    db.api_keys.push(rec); saveDb();
    return ok(res, { api_key: k2, key: { id: rec.id, app_id: rec.app_id, name: rec.name, prefix: rec.prefix, created_at: rec.created_at }, note: 'Save this key now — shown only once.' });
  }
  if (method === 'GET' && pathname === '/api/api-keys') {
    var aKl = needAuth(); if (!aKl) { return; }
    var keys = isPrivileged(aKl.user) ? db.api_keys : db.api_keys.filter(function (x) { return x.user_id === aKl.user.id; });
    return ok(res, { keys: keys.map(function (k) { return { id: k.id, app_id: k.app_id, name: k.name, prefix: k.prefix, revoked: k.revoked, created_at: k.created_at }; }) });
  }
  if (method === 'POST' && pathname.indexOf('/api/api-keys/') === 0 && pathname.endsWith('/rotate')) {
    var aKr = needAuth(); if (!aKr) { return; }
    var kid = pathname.split('/')[3];
    var kr = null; db.api_keys.forEach(function (x) { if (x.id === kid) { kr = x; } });
    if (!kr || (kr.user_id !== aKr.user.id && !isPrivileged(aKr.user))) { return err(res, 404, 'key_not_found'); }
    kr.revoked = true;
    var nk = 'nx_' + randHex(16);
    var nr = { id: uid('key'), app_id: kr.app_id, user_id: kr.user_id, name: kr.name + ' (rotated)',
      key_hash: sha256(nk), prefix: nk.slice(0, 7), revoked: false, created_at: nowIso() };
    db.api_keys.push(nr); saveDb();
    return ok(res, { api_key: nk, key: { id: nr.id, prefix: nr.prefix } });
  }
  if (method === 'POST' && pathname.indexOf('/api/api-keys/') === 0 && pathname.endsWith('/revoke')) {
    var aKv = needAuth(); if (!aKv) { return; }
    var kvid = pathname.split('/')[3];
    var kv = null; db.api_keys.forEach(function (x) { if (x.id === kvid) { kv = x; } });
    if (!kv || (kv.user_id !== aKv.user.id && !isPrivileged(aKv.user))) { return err(res, 404, 'key_not_found'); }
    kv.revoked = true; saveDb(); return ok(res, { revoked: true });
  }

  /* ---------- SMS REPORT (device-authenticated, or session for manual entry) ---------- */
  if (method === 'POST' && pathname === '/api/sms/report') {
    var devR = deviceByToken(req);
    var aSr = devR ? null : needAuth();
    if (!devR && !aSr) { return; }
    var ownerId = devR ? devR.user_id : aSr.user.id;
    var smsText = String(body.sms_text || body.text || '');
    if (!smsText) { return err(res, 400, 'sms_text_required'); }
    var parsedSms = parseSms(smsText);
    if (devR) { parsedSms.receiver_account = devR.phone || ''; }
    if (!parsedSms.provider || !parsedSms.trxid) {
      var evBad = { id: uid('sms'), user_id: ownerId, device_id: devR ? devR.id : '',
        app_id: String(body.app_id || ''), raw_hash: sha256(smsText), parsed: parsedSms,
        status: 'FAILED', error: 'unparseable_sms', source: devR ? 'device' : 'manual', created_at: nowIso() };
      db.sms_events.push(evBad); saveDb();
      return err(res, 400, 'unparseable_sms', { parsed: parsedSms, note: 'Only bKash/Nagad/Rocket received-money SMS can be parsed. No OTPs or private messages are collected.' });
    }
    var ev = { id: uid('sms'), user_id: ownerId, device_id: devR ? devR.id : '',
      app_id: String(body.app_id || ''), raw_hash: sha256(smsText), parsed: parsedSms,
      status: 'SMS_RECEIVED', source: devR ? 'device' : 'manual', created_at: nowIso() };
    db.sms_events.push(ev);
    if (devR) { devR.last_seen = nowIso(); devR.last_sync = nowIso(); devR.status = 'online'; }
    /* Match pending payments of this owner with the same provider+TrxID. */
    var matched = [];
    db.payments.forEach(function (p) {
      if (p.user_id === ownerId && p.status !== 'REJECTED' && p.status !== 'EXPIRED' && !p.credited) {
        var before = p.status;
        var m = attemptMatch(p, (function () { var c = clone(parsedSms); c.id = ev.id; return c; })());
        if (m) {
          p.updated_at = nowIso();
          ev.status = p.status === 'SMS_MATCHED' ? 'SMS_MATCHED' : 'PENDING_REVIEW';
          matched.push({ payment_id: p.id, status: p.status, credited: !!p.credited, was: before });
          runAutomation(p.status === 'SMS_MATCHED' ? 'payment_matched' : 'payment_failed', p, ev);
          if (p.status === 'SMS_MATCHED') {
            notify(p.user_id, 'payment_matched', 'পেমেন্ট মিলেছে', 'Payment matched',
              'TrxID ' + p.trxid + ' — ৳' + p.amount + (p.credited ? ' ওয়ালেটে জমা হয়েছে।' : ' অনুমোদনের অপেক্ষায়।'),
              'TrxID ' + p.trxid + ' — ৳' + p.amount + (p.credited ? ' credited to wallet.' : ' awaiting approval.'), p.id);
            /* v1.2.0: push immediately — the connected app acts on the
             * match within seconds instead of waiting for its tick. */
            notifyPaymentEvent('payment_matched', p);
          } else {
            /* Mismatch (amount/sender/receiver): push too, so the app
             * can flag it for manual review right away instead of at
             * the next tick. The app never approves on a mismatch. */
            notifyPaymentEvent('payment_failed', p);
          }
        }
      }
    });
    if (matched.length === 0) {
      runAutomation('sms_received', null, ev);
      notify(ownerId, 'sms_received', 'SMS পাওয়া গেছে', 'SMS received',
        'TrxID ' + parsedSms.trxid + ' — এখনো কোনো পেমেন্ট রিকোয়েস্টের সাথে মেলেনি।',
        'TrxID ' + parsedSms.trxid + ' — no payment request matches yet.', ev.id);
    }
    audit(ownerId, 'sms.report', 'sms/' + ev.id, 'SMS reported: ' + (parsedSms.provider || '?') + ' ' + (parsedSms.trxid || '?') + ' matched=' + matched.length);
    saveDb();
    return ok(res, { sms_event: ev, parsed: parsedSms, matched: matched, duplicate_note: 'Reporting the same SMS again never credits twice — the ledger idempotency key blocks it.' });
  }
  if (method === 'GET' && pathname === '/api/sms/events') {
    var aSe = needAuth(); if (!aSe) { return; }
    var evs = isPrivileged(aSe.user) ? db.sms_events : db.sms_events.filter(function (x) { return x.user_id === aSe.user.id; });
    return ok(res, { sms_events: evs.slice(-200).reverse() });
  }

  /* ---------- PAYMENTS ---------- */
  if (method === 'POST' && pathname === '/api/payments') {
    var aPc = needAuth(); if (!aPc) { return; }
    var provider = String(body.provider || '').toLowerCase().trim();
    var trxid = normTrx(body.trxid);
    var amount = num(body.amount, NaN);
    if (['bkash', 'nagad', 'rocket'].indexOf(provider) < 0) { return err(res, 400, 'unknown_provider'); }
    if (isNaN(amount) || amount <= 0) { return err(res, 400, 'invalid_amount'); }
    var v = validateTrxId(provider, trxid);
    var pay = { id: uid('pay'), user_id: aPc.user.id, app_id: String(body.app_id || ''),
      provider: provider, trxid: trxid, amount: amount,
      sender_number: String(body.sender_number || ''), receiver_account: String(body.receiver_account || ''),
      status: 'PENDING_REVIEW', credited: false, flags: {}, error_code: null,
      reject_reason: '', verification_method: '', created_at: nowIso(), updated_at: nowIso() };
    if (!v.ok) {
      pay.status = 'REJECTED'; pay.reject_reason = v.reason; pay.error_code = 'INVALID_TRXID';
      db.payments.push(pay);
      audit(aPc.user.id, 'payment.rejected_invalid_trxid', 'payments/' + pay.id, provider + ' ' + trxid + ' invalid format');
      notifyPaymentEvent('payment_failed', pay);
      saveDb(); return ok(res, { payment: pay });
    }
    var dup = null;
    db.payments.forEach(function (x) {
      if (x.provider === provider && normTrx(x.trxid) === trxid && x.status !== 'REJECTED') { dup = x; }
    });
    if (dup) {
      pay.status = 'REJECTED'; pay.reject_reason = 'duplicate_trxid'; pay.error_code = 'DUPLICATE_TRXID';
      db.payments.push(pay);
      audit(aPc.user.id, 'payment.rejected_duplicate', 'payments/' + pay.id, provider + ' ' + trxid + ' already used by ' + dup.id);
      notifyPaymentEvent('payment_failed', pay);
      saveDb(); return ok(res, { payment: pay });
    }
    db.payments.push(pay);
    /* An SMS may already have arrived before the request was created. */
    var m2 = matchExistingSms(pay);
    if (m2) { pay.updated_at = nowIso(); }
    /* v1.2.0: a create-time match used to fire NOTHING — the connected
     * app only learned about it at its next tick (up to 10 min later).
     * Push now, exactly like an SMS-time match. */
    if (m2 && pay.status === 'SMS_MATCHED') { notifyPaymentEvent('payment_matched', pay); }
    else if (m2) { notifyPaymentEvent('payment_failed', pay); }
    runAutomation('payment_created', pay, null);
    audit(aPc.user.id, 'payment.create', 'payments/' + pay.id, provider + ' ' + trxid + ' ৳' + amount + ' -> ' + pay.status);
    saveDb();
    return ok(res, { payment: pay });
  }
  if (method === 'GET' && pathname === '/api/payments') {
    var aPl = needAuth(); if (!aPl) { return; }
    var list = isPrivileged(aPl.user) ? db.payments : db.payments.filter(function (x) { return x.user_id === aPl.user.id; });
    if (q.status) { list = list.filter(function (x) { return x.status === q.status; }); }
    if (q.provider) { list = list.filter(function (x) { return x.provider === q.provider; }); }
    return ok(res, { payments: list.slice().reverse() });
  }
  if (method === 'GET' && pathname.indexOf('/api/payments/') === 0 && pathname.endsWith('/diagnostics')) {
    var aPd = needAuth(); if (!aPd) { return; }
    var pdid = pathname.split('/')[3];
    var pd = findPayment(pdid);
    if (!pd || (pd.user_id !== aPd.user.id && !isPrivileged(aPd.user))) { return err(res, 404, 'payment_not_found'); }
    return ok(res, { diagnostics: diagnosticsFor(pd) });
  }
  if (method === 'GET' && pathname.indexOf('/api/payments/') === 0) {
    var aPg = needAuth(); if (!aPg) { return; }
    var pgid = pathname.split('/')[3];
    var pg = findPayment(pgid);
    if (!pg || (pg.user_id !== aPg.user.id && !isPrivileged(aPg.user))) { return err(res, 404, 'payment_not_found'); }
    return ok(res, { payment: pg, diagnostics: diagnosticsFor(pg) });
  }
  if (method === 'POST' && pathname.indexOf('/api/payments/') === 0 && pathname.endsWith('/approve')) {
    var aPa = needAuth(); if (!aPa) { return; }
    if (!can(aPa.user, 'payments.manage') && !can(aPa.user, 'payments.review')) { return err(res, 403, 'forbidden'); }
    var paid = pathname.split('/')[3];
    var pa = findPayment(paid);
    if (!pa) { return err(res, 404, 'payment_not_found'); }
    if (pa.status === 'REJECTED' || pa.status === 'EXPIRED') { return err(res, 400, 'cannot_approve_' + pa.status.toLowerCase()); }
    if (pa.credited) { return ok(res, { payment: pa, already_credited: true }); }
    var cr = creditWallet(pa.user_id, pa);
    if (cr.credited) { pa.credited = true; pa.credited_at = nowIso(); }
    pa.status = 'SMS_MATCHED'; pa.updated_at = nowIso(); pa.verification_method = pa.verification_method || 'manual_approve';
    notify(pa.user_id, 'payment_verified', 'পেমেন্ট অনুমোদিত', 'Payment approved', 'TrxID ' + pa.trxid + ' — ৳' + pa.amount + ' জমা হয়েছে।', 'TrxID ' + pa.trxid + ' — ৳' + pa.amount + ' credited.', pa.id);
    notifyPaymentEvent('payment_verified', pa);
    audit(aPa.user.id, 'payment.approve', 'payments/' + pa.id, 'approved by ' + aPa.user.email + (cr.already ? ' (already credited, no double credit)' : ''));
    saveDb(); return ok(res, { payment: pa, already_credited: cr.already });
  }
  if (method === 'POST' && pathname.indexOf('/api/payments/') === 0 && pathname.endsWith('/reject')) {
    var aPrj = needAuth(); if (!aPrj) { return; }
    if (!can(aPrj.user, 'payments.manage') && !can(aPrj.user, 'payments.review')) { return err(res, 403, 'forbidden'); }
    var prjid = pathname.split('/')[3];
    var prj = findPayment(prjid);
    if (!prj) { return err(res, 404, 'payment_not_found'); }
    if (prj.credited) { return err(res, 400, 'already_credited_cannot_reject'); }
    prj.status = 'REJECTED'; prj.reject_reason = String(body.reason || 'manual_reject'); prj.error_code = 'MANUAL_REJECT'; prj.updated_at = nowIso();
    runAutomation('payment_failed', prj, null);
    notifyPaymentEvent('payment_failed', prj);
    audit(aPrj.user.id, 'payment.reject', 'payments/' + prj.id, 'rejected: ' + prj.reject_reason);
    saveDb(); return ok(res, { payment: prj });
  }

  /* ---------- WALLET ---------- */
  if (method === 'GET' && pathname === '/api/wallet') {
    var aW = needAuth(); if (!aW) { return; }
    return ok(res, { wallet: walletOf(aW.user.id) });
  }
  if (method === 'GET' && pathname === '/api/wallet/ledger') {
    var aWl = needAuth(); if (!aWl) { return; }
    var le = isPrivileged(aWl.user) ? ledger : ledger.filter(function (x) { return x.user_id === aWl.user.id; });
    return ok(res, { ledger: le.slice().reverse() });
  }

  /* ---------- WEBHOOKS ---------- */
  if (method === 'POST' && pathname === '/api/webhooks') {
    var aWh = needAuth(); if (!aWh) { return; }
    var wurl = String(body.url || '');
    if (wurl.indexOf('http://') !== 0 && wurl.indexOf('https://') !== 0) { return err(res, 400, 'invalid_url'); }
    var wsec = randHex(16);
    var wh = { id: uid('wh'), user_id: aWh.user.id, app_id: String(body.app_id || ''),
      url: wurl, events: Array.isArray(body.events) ? body.events : ['payment_matched'],
      secret_hash: sha256(wsec), enabled: true, created_at: nowIso() };
    db.webhooks.push(wh); saveDb();
    return ok(res, { webhook: wh, webhook_secret: wsec, note: 'Save this secret now — shown only once. Verify deliveries with HMAC-SHA256(SHA256(secret), body).' });
  }
  if (method === 'GET' && pathname === '/api/webhooks') {
    var aWhl = needAuth(); if (!aWhl) { return; }
    var whs = isPrivileged(aWhl.user) ? db.webhooks : db.webhooks.filter(function (x) { return x.user_id === aWhl.user.id; });
    return ok(res, { webhooks: whs, deliveries: db.webhook_deliveries.slice(-100).reverse() });
  }
  if (method === 'POST' && pathname.indexOf('/api/webhooks/') === 0 && pathname.endsWith('/test')) {
    var aWt = needAuth(); if (!aWt) { return; }
    var wid = pathname.split('/')[3];
    var w = null; db.webhooks.forEach(function (x) { if (x.id === wid) { w = x; } });
    if (!w || (w.user_id !== aWt.user.id && !isPrivileged(aWt.user))) { return err(res, 404, 'webhook_not_found'); }
    var before = db.webhook_deliveries.length;
    deliverWebhook(w.app_id, 'test', null, w);
    /* deliverWebhook is async; wait briefly so the test result is real. */
    return new Promise(function (resolve) {
      setTimeout(function () {
        var d = db.webhook_deliveries.slice(before);
        resolve(ok(res, { test_event: 'test', deliveries: d }));
      }, 1500);
    });
  }
  if (method === 'DELETE' && pathname.indexOf('/api/webhooks/') === 0) {
    var aWd = needAuth(); if (!aWd) { return; }
    var wdid = pathname.split('/')[3];
    db.webhooks = db.webhooks.filter(function (x) { return !(x.id === wdid && (x.user_id === aWd.user.id || isPrivileged(aWd.user))); });
    saveDb(); return ok(res, { deleted: true });
  }

  /* ---------- AUTOMATION ---------- */
  if (method === 'POST' && pathname === '/api/automation/rules') {
    var aAr = needAuth(); if (!aAr) { return; }
    if (!can(aAr.user, 'own.automation') && !isPrivileged(aAr.user)) { return err(res, 403, 'forbidden'); }
    var rule = { id: uid('rul'), user_id: aAr.user.id, name: String(body.name || 'Rule'),
      when_event: String(body.when_event || 'payment_matched'),
      conditions: Array.isArray(body.conditions) ? body.conditions : [],
      then_action: String(body.then_action || 'notify'), enabled: true, created_at: nowIso() };
    db.automation_rules.push(rule); saveDb();
    return ok(res, { rule: rule });
  }
  if (method === 'GET' && pathname === '/api/automation/rules') {
    var aArl = needAuth(); if (!aArl) { return; }
    var rules = isPrivileged(aArl.user) ? db.automation_rules : db.automation_rules.filter(function (x) { return x.user_id === aArl.user.id; });
    return ok(res, { rules: rules });
  }
  if (method === 'GET' && pathname === '/api/automation/runs') {
    var aArn = needAuth(); if (!aArn) { return; }
    return ok(res, { runs: db.automation_runs.slice(-200).reverse() });
  }
  if (method === 'POST' && pathname.indexOf('/api/automation/rules/') === 0 && pathname.endsWith('/toggle')) {
    var aAt = needAuth(); if (!aAt) { return; }
    var rid2 = pathname.split('/')[4];
    var rl = null; db.automation_rules.forEach(function (x) { if (x.id === rid2) { rl = x; } });
    if (!rl || (rl.user_id !== aAt.user.id && !isPrivileged(aAt.user))) { return err(res, 404, 'rule_not_found'); }
    rl.enabled = !rl.enabled; saveDb(); return ok(res, { rule: rl });
  }
  if (method === 'DELETE' && pathname.indexOf('/api/automation/rules/') === 0) {
    var aAdel = needAuth(); if (!aAdel) { return; }
    var rdel = pathname.split('/')[4];
    db.automation_rules = db.automation_rules.filter(function (x) { return !(x.id === rdel && (x.user_id === aAdel.user.id || isPrivileged(aAdel.user))); });
    saveDb(); return ok(res, { deleted: true });
  }

  /* ---------- NOTIFICATIONS ---------- */
  if (method === 'GET' && pathname === '/api/notifications') {
    var aN = needAuth(); if (!aN) { return; }
    var ns = db.notifications.filter(function (x) { return x.user_id === aN.user.id; });
    return ok(res, { notifications: ns.slice().reverse(), unread: ns.filter(function (x) { return !x.read; }).length });
  }
  if (method === 'POST' && pathname === '/api/notifications/read-all') {
    var aNr = needAuth(); if (!aNr) { return; }
    db.notifications.forEach(function (x) { if (x.user_id === aNr.user.id) { x.read = true; } });
    saveDb(); return ok(res, { read: true });
  }
  if (method === 'POST' && pathname.indexOf('/api/notifications/') === 0 && pathname.endsWith('/read')) {
    var aN1 = needAuth(); if (!aN1) { return; }
    var nid = pathname.split('/')[3];
    db.notifications.forEach(function (x) { if (x.id === nid && x.user_id === aN1.user.id) { x.read = true; } });
    saveDb(); return ok(res, { read: true });
  }

  /* ---------- SUPPORT ---------- */
  if (method === 'POST' && pathname === '/api/support/tickets') {
    var aSt = needAuth(); if (!aSt) { return; }
    var t = { id: uid('tkt'), user_id: aSt.user.id, subject: String(body.subject || 'Support'),
      category: String(body.category || 'general'), priority: String(body.priority || 'normal'),
      status: 'open', messages: [{ by: aSt.user.id, by_role: aSt.user.role, text: String(body.message || ''), at: nowIso() }],
      created_at: nowIso(), updated_at: nowIso() };
    db.support_tickets.push(t); saveDb();
    return ok(res, { ticket: t });
  }
  if (method === 'GET' && pathname === '/api/support/tickets') {
    var aStl = needAuth(); if (!aStl) { return; }
    var ts = isPrivileged(aStl.user) ? db.support_tickets : db.support_tickets.filter(function (x) { return x.user_id === aStl.user.id; });
    return ok(res, { tickets: ts.slice().reverse() });
  }
  if (method === 'POST' && pathname.indexOf('/api/support/tickets/') === 0 && pathname.endsWith('/reply')) {
    var aSr2 = needAuth(); if (!aSr2) { return; }
    var tid = pathname.split('/')[4];
    var tk = null; db.support_tickets.forEach(function (x) { if (x.id === tid) { tk = x; } });
    if (!tk || (tk.user_id !== aSr2.user.id && !isPrivileged(aSr2.user))) { return err(res, 404, 'ticket_not_found'); }
    tk.messages.push({ by: aSr2.user.id, by_role: aSr2.user.role, text: String(body.message || ''), at: nowIso() });
    tk.status = isPrivileged(aSr2.user) ? 'answered' : 'open'; tk.updated_at = nowIso();
    saveDb(); return ok(res, { ticket: tk });
  }
  if (method === 'POST' && pathname.indexOf('/api/support/tickets/') === 0 && pathname.endsWith('/close')) {
    var aSc = needAuth(); if (!aSc) { return; }
    var tcid = pathname.split('/')[4];
    var tc = null; db.support_tickets.forEach(function (x) { if (x.id === tcid) { tc = x; } });
    if (!tc || (tc.user_id !== aSc.user.id && !isPrivileged(aSc.user))) { return err(res, 404, 'ticket_not_found'); }
    tc.status = 'closed'; tc.updated_at = nowIso(); saveDb(); return ok(res, { ticket: tc });
  }

  /* ---------- EXTERNAL API v1 (API-key auth) ---------- */
  if (pathname.indexOf('/api/v1/') === 0) {
    if (!rateOk(ip + ':v1', 60)) { return err(res, 429, 'rate_limited'); }
    var ak = appByApiKey(req);
    if (!ak) { return err(res, 401, 'invalid_api_key'); }
    if (method === 'GET' && pathname.indexOf('/api/v1/payments/') === 0) {
      var trx = decodeURIComponent(pathname.split('/')[4] || '');
      /* ?payment_id= returns ONE exact payment of this app (used by
       * integrations that stored the payment id at create time — a
       * TrxID lookup can return a different record when the same
       * TrxID was later re-submitted as a duplicate). Without it,
       * the last matching payment of this app wins. */
      var pid = q && q.payment_id ? String(q.payment_id) : '';
      var foundP = null;
      db.payments.forEach(function (p) {
        if (p.app_id !== (ak.app ? ak.app.id : '')) { return; }
        if (pid) { if (p.id === pid) { foundP = p; } return; }
        if (normTrx(p.trxid) === normTrx(trx)) { foundP = p; }
      });
      if (!foundP) { return err(res, 404, 'payment_not_found'); }
      return ok(res, { payment: { id: foundP.id, trxid: foundP.trxid, provider: foundP.provider, amount: foundP.amount, status: foundP.status, credited: foundP.credited,
        sender_number: foundP.sender_number || '', receiver_account: foundP.receiver_account || '',
        flags: foundP.flags || {}, error_code: foundP.error_code || null, reject_reason: foundP.reject_reason || '' } });
    }
    if (method === 'POST' && pathname === '/api/v1/payments') {
      /* External create — same validation + match behaviour as the session
       * POST /api/payments, but authenticated by the app's API key and
       * scoped to that app. The payment belongs to the key owner's user
       * (the account whose Gateway device reports the SMS), so an SMS
       * reported by that user's device can match it. Invalid format ->
       * saved REJECTED / invalid_trxid_format; duplicate TrxID ->
       * saved REJECTED / duplicate_trxid; otherwise PENDING_REVIEW and
       * an immediate match if the SMS was already reported. */
      var provider = String(body.provider || '').toLowerCase().trim();
      var trxid = normTrx(body.trxid);
      var amount = num(body.amount, NaN);
      if (['bkash', 'nagad', 'rocket'].indexOf(provider) < 0) { return err(res, 400, 'unknown_provider'); }
      if (isNaN(amount) || amount <= 0) { return err(res, 400, 'invalid_amount'); }
      var v = validateTrxId(provider, trxid);
      var pay = { id: uid('pay'), user_id: ak.key.user_id, app_id: ak.app ? ak.app.id : '',
        provider: provider, trxid: trxid, amount: amount,
        sender_number: String(body.sender_number || ''), receiver_account: String(body.receiver_account || ''),
        status: 'PENDING_REVIEW', credited: false, flags: {}, error_code: null,
        reject_reason: '', verification_method: '', created_at: nowIso(), updated_at: nowIso() };
      if (!v.ok) {
        pay.status = 'REJECTED'; pay.reject_reason = v.reason; pay.error_code = 'INVALID_TRXID';
        db.payments.push(pay);
        audit(ak.key.user_id, 'payment.rejected_invalid_trxid', 'payments/' + pay.id, provider + ' ' + trxid + ' invalid format (v1)');
        notifyPaymentEvent('payment_failed', pay);
        saveDb(); return ok(res, { payment: pay });
      }
      var dup = null;
      db.payments.forEach(function (x) {
        if (x.provider === provider && normTrx(x.trxid) === trxid && x.status !== 'REJECTED') { dup = x; }
      });
      if (dup) {
        pay.status = 'REJECTED'; pay.reject_reason = 'duplicate_trxid'; pay.error_code = 'DUPLICATE_TRXID';
        db.payments.push(pay);
        audit(ak.key.user_id, 'payment.rejected_duplicate', 'payments/' + pay.id, provider + ' ' + trxid + ' already used by ' + dup.id + ' (v1)');
        notifyPaymentEvent('payment_failed', pay);
        saveDb(); return ok(res, { payment: pay });
      }
      db.payments.push(pay);
      /* An SMS may already have arrived before the request was created. */
      var m2 = matchExistingSms(pay);
      if (m2) { pay.updated_at = nowIso(); }
      /* v1.2.0: push a create-time match immediately (see session
       * create above) — without this the app waited for its tick. */
      if (m2 && pay.status === 'SMS_MATCHED') { notifyPaymentEvent('payment_matched', pay); }
      else if (m2) { notifyPaymentEvent('payment_failed', pay); }
      runAutomation('payment_created', pay, null);
      audit(ak.key.user_id, 'payment.create', 'payments/' + pay.id, provider + ' ' + trxid + ' ৳' + amount + ' -> ' + pay.status + ' (v1)');
      saveDb();
      return ok(res, { payment: pay });
    }
    if (method === 'POST' && pathname === '/api/v1/payments/verify') {
      var vtrx = normTrx(body.trxid);
      var vprov = String(body.provider || '').toLowerCase();
      var fp = null;
      /* Prefer a payment of THIS app, and prefer a credited / non-rejected
       * record — a later duplicate REJECTED record must never shadow the
       * real credited payment with the same TrxID. */
      db.payments.forEach(function (p) {
        if (normTrx(p.trxid) !== vtrx) { return; }
        if (vprov && p.provider !== vprov) { return; }
        if (ak.app && p.app_id !== ak.app.id) { return; }
        if (!fp) { fp = p; return; }
        if (fp.status === 'REJECTED' && p.status !== 'REJECTED') { fp = p; return; }
        if (!fp.credited && p.credited) { fp = p; }
      });
      if (!fp) { return ok(res, { verified: false, status: 'NOT_FOUND' }); }
      return ok(res, { verified: fp.credited, status: fp.status, amount: fp.amount, provider: fp.provider, trxid: fp.trxid,
        note: 'SMS_MATCHED means the SMS matched. PROVIDER_VERIFIED is never returned in Phase 1 — no provider API exists.' });
    }
    return err(res, 404, 'not_found');
  }

  return err(res, 404, 'not_found');
}

var server = http.createServer(function (req, res) {
  readBody(req).then(function (body) {
    var out = route(req, res, body);
    if (out && typeof out.then === 'function') {
      out.then(function () {}).catch(function (e) {
        try { err(res, 500, 'internal_error'); } catch (e2) {}
        console.error('[nexus] route error', e && e.stack || e);
      });
    }
  }).catch(function (e) {
    try { err(res, 500, 'internal_error'); } catch (e2) {}
  });
});

if (require.main === module) {
  server.listen(PORT, function () {
    console.log('[nexus] NEXUS GATEWAY Phase 1 listening on port ' + PORT + ' — data dir ' + DATA_DIR);
    console.log('[nexus] Open http://localhost:' + PORT + '/ — first registered account becomes master_admin.');
  });
}
module.exports.server = server;
