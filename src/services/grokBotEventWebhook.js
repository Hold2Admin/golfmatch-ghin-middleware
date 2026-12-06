/**
 * Event notify to Grok Bot webhook (Cursor-hosted).
 * No-op when URL env is missing. Never throws to callers.
 * Returns a Promise so request handlers can await delivery before ending the response
 * (fire-and-forget fetch can be aborted when the App Service request completes).
 */

const { createLogger } = require('../utils/logger');

const logger = createLogger('grokBotEventWebhook');

// Hold2 runs his Grok Bot routines on one of two accounts at a time and each sender posts to both
// (Hold2 t33u 12/6/26). The paused account's copy answers 400 "Automation <id> is disabled": expected, not a failure.
const WEBHOOK_TARGET_ENV = [
  { label: 'account1', urlEnv: 'GROK_BOT_EVENT_WEBHOOK_URL', authorizationEnv: 'GROK_BOT_EVENT_WEBHOOK_AUTHORIZATION' },
  { label: 'account2', urlEnv: 'GROK_BOT_EVENT_WEBHOOK_URL_2', authorizationEnv: 'GROK_BOT_EVENT_WEBHOOK_AUTHORIZATION_2' },
];
const PAUSED_ROUTINE_STATUS = 400;
const PAUSED_ROUTINE_MARKER = 'is disabled';

function getWebhookTargets() {
  return WEBHOOK_TARGET_ENV.map((target) => ({
    label: target.label,
    url: process.env[target.urlEnv],
    authorization: process.env[target.authorizationEnv],
  }));
}

async function postToTarget(target, type, body, timeoutMs) {
  const hasUrl = typeof target.url === 'string' && target.url.length > 0;
  if (!hasUrl) {
    logger.error('Grok Bot event not sent; webhook URL is not loaded', { type, target: target.label });
    return { ok: false, paused: false, status: null, error: 'missing_url' };
  }
  const headers = {
    'Content-Type': 'application/json',
  };
  const hasAuthorization = typeof target.authorization === 'string' && target.authorization.length > 0;
  if (hasAuthorization) {
    headers.Authorization = target.authorization;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(target.url, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
    });
    if (response.ok) {
      logger.info('Grok Bot event sent', { type, target: target.label, status: response.status });
      return { ok: true, paused: false, status: response.status, error: null };
    }
    const responseText = await response.text();
    const isPausedRoutine = response.status === PAUSED_ROUTINE_STATUS && responseText.includes(PAUSED_ROUTINE_MARKER);
    if (isPausedRoutine) {
      logger.info('Grok Bot event skipped by paused routine on this account', { type, target: target.label });
      return { ok: false, paused: true, status: response.status, error: null };
    }
    logger.error('Grok Bot event rejected by webhook', { type, target: target.label, status: response.status });
    return { ok: false, paused: false, status: response.status, error: 'non_2xx' };
  } catch (err) {
    logger.error('Grok Bot event send failed', { type, target: target.label, error: String(err) });
    return { ok: false, paused: false, status: null, error: String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {{ type: string, userId?: number|null, email?: string|null, name?: string|null, at?: string|Date|null, meta?: object }} event
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, status?: number|null, error?: string|null }>}
 */
async function emitGrokBotEvent(event, options = {}) {
  try {
    const type = String(event?.type || '').trim();
    if (!type) {
      return { ok: false, skipped: true, status: null, error: 'missing_type' };
    }

    const atValue = event?.at ? new Date(event.at) : new Date();
    const payload = {
      type,
      userId: event?.userId == null || event?.userId === '' ? null : Number(event.userId),
      email: event?.email == null ? null : String(event.email),
      name: event?.name == null ? null : String(event.name),
      at: Number.isNaN(atValue.getTime()) ? new Date().toISOString() : atValue.toISOString(),
      meta: event?.meta && typeof event.meta === 'object' ? event.meta : {},
    };

    if (!Number.isFinite(payload.userId)) {
      payload.userId = null;
    }

    const timeoutMs = Number(options.timeoutMs);
    const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 4000;
    const body = JSON.stringify(payload);
    const results = await Promise.all(getWebhookTargets().map((target) => postToTarget(target, type, body, safeTimeout)));
    const delivered = results.find((result) => result.ok);
    if (delivered) {
      return { ok: true, skipped: false, status: delivered.status, error: null };
    }
    const failed = results.find((result) => !result.paused);
    if (failed) {
      return { ok: false, skipped: false, status: failed.status, error: failed.error };
    }
    logger.error('Grok Bot event not run; routine is paused on both accounts', { type });
    return { ok: false, skipped: false, status: PAUSED_ROUTINE_STATUS, error: 'paused_on_both_accounts' };
  } catch (err) {
    logger.error('Grok Bot event send failed', { type: event?.type, error: String(err) });
    return { ok: false, skipped: false, status: null, error: String(err?.message || err) };
  }
}

module.exports = {
  emitGrokBotEvent,
};
