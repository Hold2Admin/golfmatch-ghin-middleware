/**
 * Runs the USGA tee id check every night at 3:00 AM Eastern (after the 12:05 ratings purge):
 * Sunday checks every cached USGA course, other nights the courses players are headed to or
 * just played. Sends a Grok Bot event when any course's tee ids changed or a check failed.
 */
const { createLogger } = require('../utils/logger');
const { DateTime } = require('luxon');
const courseCachePolicy = require('./courseCachePolicy');
const { emitGrokBotEvent } = require('./grokBotEventWebhook');
const { runUpcomingPlayTeeIdCheck, runCatalogTeeIdCheck } = require('./teeIdCheckService');

const logger = createLogger('teeIdCheckScheduler');
const MAX_TIMEOUT_MS = 2147483647;
const RUN_HOUR = 3;
const CATALOG_WEEKDAY = 7; // Sunday (Luxon)

let timer = null;
let inFlight = false;
let nextRunAt = null;

function computeNextRun(nowUtc) {
  const nowLocal = nowUtc.setZone(courseCachePolicy.DAY_TTL_ZONE);
  let candidate = nowLocal.startOf('day').set({ hour: RUN_HOUR });
  if (candidate <= nowLocal) {
    candidate = candidate.plus({ days: 1 });
  }
  return candidate;
}

function notifyResult(summary) {
  if (summary.changed === 0 && summary.failed === 0) {
    return;
  }
  emitGrokBotEvent({
    type: 'tee-ids.changed',
    meta: {
      scope: summary.scope,
      checked: summary.checked,
      changed: summary.changed,
      failed: summary.failed,
      changes: summary.changes.map((c) => ({
        courseId: c.courseId,
        courseName: c.courseName,
        addedTeeIds: c.addedTeeIds.length,
        removedTeeIds: c.removedTeeIds.length
      })),
      failures: summary.failures
    }
  });
}

async function runOnce(runAtLocal) {
  if (inFlight) {
    logger.warn('Tee id check skipped; previous run still in progress');
    return null;
  }
  inFlight = true;
  try {
    const isCatalogNight = runAtLocal.weekday === CATALOG_WEEKDAY;
    const summary = isCatalogNight ? await runCatalogTeeIdCheck() : await runUpcomingPlayTeeIdCheck();
    logger.info('Tee id check completed', {
      scope: summary.scope,
      checked: summary.checked,
      same: summary.same,
      changed: summary.changed,
      notFound: summary.notFound,
      manual: summary.manual,
      failed: summary.failed
    });
    notifyResult(summary);
    return summary;
  } catch (error) {
    logger.error('Tee id check run failed', { error: error.message });
    emitGrokBotEvent({ type: 'tee-ids.check.failed', meta: { error: error.message } });
    return null;
  } finally {
    inFlight = false;
  }
}

function scheduleNext() {
  nextRunAt = computeNextRun(DateTime.utc());
  const targetMs = nextRunAt.toMillis();
  const wait = () => {
    const remaining = targetMs - Date.now();
    if (remaining > 0) {
      timer = setTimeout(wait, Math.min(remaining, MAX_TIMEOUT_MS));
      return;
    }
    const runAtLocal = nextRunAt;
    runOnce(runAtLocal).finally(scheduleNext);
  };
  wait();
}

function startTeeIdCheckScheduler() {
  // The check writes the shared prod CacheDB and golfdb mirror, so only the Azure-hosted middleware runs it.
  if (!process.env.WEBSITE_INSTANCE_ID) {
    logger.info('Tee id check scheduler not started; not running on Azure App Service');
    return { enabled: false, reason: 'not_azure' };
  }
  scheduleNext();
  logger.info('Tee id check scheduler started', { nextRunAt: nextRunAt.toISO() });
  return { enabled: true, nextRunAtUtc: nextRunAt.toUTC().toISO() };
}

function stopTeeIdCheckScheduler() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

module.exports = {
  computeNextRun,
  runOnce,
  startTeeIdCheckScheduler,
  stopTeeIdCheckScheduler
};
