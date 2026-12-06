/**
 * Proactive USGA tee id check. USGA can re-issue a course's tee ids without a course webhook
 * (Lakewood Golf Club - Dogwood 37054, 11/29/26: 12 of 14 tees). For each course this compares
 * USGA's current tee ids with the cached ones; a match stores nothing, a mismatch runs the full
 * course sync (cache + golfdb mirror; ratings keep the day-ttl expiry).
 * Replaces nothing: the full-catalog ratings reconciliation stays blocked under day-ttl (e57aef9).
 */
const { createLogger } = require('../utils/logger');
const usaGhinApiClient = require('./usaGhinApiClient');
const {
  readCourseCacheSnapshot,
  processCourseSync,
  getReconciliationCandidateCourseIds,
  listUpcomingPlayGolfDbCourseIds,
  validateCourseForSync
} = require('./courseSyncService');
const { prepareCourseForImport } = require('./courseImportPreparation');

const logger = createLogger('teeIdCheckService');

// USGA lets 200 course calls a minute succeed and answers 429 past that (Sunday catalog check
// 12/6/26: 198-200 succeeded every minute while 300-2,000 a minute were refused). Start at most
// 150 course checks a minute so the app's own course calls keep the other 50.
const CHECK_CONCURRENCY = 3;
const CHECKS_PER_MINUTE = 150;
const CHECK_START_INTERVAL_MS = 60000 / CHECKS_PER_MINUTE;
const CATALOG_PAGE_SIZE = 500;
const MAX_LISTED_CHANGES = 25;

function teeIdSet(tees) {
  return new Set(tees.map((tee) => String(tee.teeId)));
}

function sameTeeIds(a, b) {
  if (a.size !== b.size) {
    return false;
  }
  for (const id of a) {
    if (!b.has(id)) {
      return false;
    }
  }
  return true;
}

/**
 * @param {string} courseId
 * @returns {Promise<{courseId: string, status: 'same'|'changed'|'not_found'|'manual', courseName?: string, addedTeeIds?: string[], removedTeeIds?: string[]}>}
 */
async function checkCourseTeeIds(courseId) {
  const snapshot = await readCourseCacheSnapshot(courseId);
  if (snapshot.exists && String(snapshot.courseRow.cacheSource).trim().toUpperCase() === 'MANUAL') {
    return { courseId, status: 'manual' };
  }

  const course = await usaGhinApiClient.getCourse(courseId);
  if (!course) {
    return { courseId, status: 'not_found' };
  }

  // Compare the tees the import keeps, not USGA's raw list: the sync drops tees USGA posts
  // without holes (Sea Pines Resort - Heron Point 8221, Orange 847787/847788, 11/30/26), so the
  // raw list never matches the cache and the course re-synced as "changed" every night.
  const prepared = await prepareCourseForImport(course, validateCourseForSync, { client: usaGhinApiClient });
  const usgaIds = teeIdSet(prepared.course.tees);
  const cachedIds = teeIdSet(snapshot.tees);
  if (snapshot.exists && sameTeeIds(usgaIds, cachedIds)) {
    return { courseId, status: 'same' };
  }

  await processCourseSync(course, { detectNoop: true, fromRecon: true });
  return {
    courseId,
    status: 'changed',
    courseName: course.courseName,
    addedTeeIds: [...usgaIds].filter((id) => !cachedIds.has(id)),
    removedTeeIds: [...cachedIds].filter((id) => !usgaIds.has(id))
  };
}

/**
 * @param {string[]} courseIds
 * @returns {Promise<{checked: number, same: number, changed: number, notFound: number, manual: number, failed: number, changes: object[], failures: object[]}>}
 */
async function checkCoursesTeeIds(courseIds) {
  const ids = Array.from(new Set(courseIds.map(String)));
  const summary = { checked: 0, same: 0, changed: 0, notFound: 0, manual: 0, failed: 0, changes: [], failures: [] };
  let cursor = 0;
  let nextStartAt = Date.now();

  // One shared start time for all workers keeps the whole check under CHECKS_PER_MINUTE.
  async function waitForStartSlot() {
    const startAt = Math.max(nextStartAt, Date.now());
    nextStartAt = startAt + CHECK_START_INTERVAL_MS;
    const delayMs = startAt - Date.now();
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  async function runWorker() {
    while (cursor < ids.length) {
      const courseId = ids[cursor];
      cursor += 1;
      await waitForStartSlot();
      try {
        const result = await checkCourseTeeIds(courseId);
        summary.checked += 1;
        if (result.status === 'same') summary.same += 1;
        if (result.status === 'not_found') summary.notFound += 1;
        if (result.status === 'manual') summary.manual += 1;
        if (result.status === 'changed') {
          summary.changed += 1;
          logger.warn('USGA tee ids changed; course re-synced', result);
          if (summary.changes.length < MAX_LISTED_CHANGES) {
            summary.changes.push(result);
          }
        }
      } catch (error) {
        summary.failed += 1;
        logger.error('Tee id check failed', { courseId, error: error.message });
        if (summary.failures.length < MAX_LISTED_CHANGES) {
          summary.failures.push({ courseId, error: error.message });
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, ids.length) }, runWorker));
  return summary;
}

/** Courses players are headed to or just played (from the app). */
async function runUpcomingPlayTeeIdCheck() {
  const courseIds = await listUpcomingPlayGolfDbCourseIds();
  return { scope: 'upcoming-play', ...(await checkCoursesTeeIds(courseIds)) };
}

/** Every USGA course in the cache (MANUAL excluded by the candidate query). */
async function runCatalogTeeIdCheck() {
  const courseIds = [];
  let offset = 0;
  while (true) {
    const page = await getReconciliationCandidateCourseIds({ offset, batchSize: CATALOG_PAGE_SIZE });
    courseIds.push(...page.courseIds);
    if (!page.hasMore) {
      break;
    }
    offset = page.nextOffset;
  }
  return { scope: 'catalog', ...(await checkCoursesTeeIds(courseIds)) };
}

module.exports = {
  checkCourseTeeIds,
  checkCoursesTeeIds,
  runUpcomingPlayTeeIdCheck,
  runCatalogTeeIdCheck
};
