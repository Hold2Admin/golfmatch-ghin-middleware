const database = require('./database');
const { createLogger } = require('../utils/logger');
const { trackDependency } = require('../utils/appinsights');
const { readCallbackReply } = require('../utils/callbackReplies');
const usaGhinApiClient = require('./usaGhinApiClient');
const { prepareCourseForImport } = require('./courseImportPreparation');
const crypto = require('crypto');
const {
  recordReceived,
  recordProcessedNochange,
  recordProcessedUpdated,
  recordFailed,
  recordReconciliationRun
} = require('./syncMetricsService');
const { persistReconciliationRun } = require('./reconciliationHistoryService');
const courseCachePolicy = require('./courseCachePolicy');
const { readId, readCourseId, readGhinTeeId } = require('../utils/usgaIds');

const logger = createLogger('courseSyncService');
let cacheTablesEnsured = false;
let cacheWritesInFlight = 0;
const cacheWriteWaiters = [];
let mirrorCallbacksInFlight = 0;
const mirrorCallbackWaiters = [];
const courseFetchInFlight = new Map();

/** The one reader for a USGA course id: non-blank text or a number, trimmed. Anything else throws. */
function getCacheWriteConcurrency() {
  const configured = Number(
    process.env.GHIN_CACHE_WRITE_CONCURRENCY
    || process.env.GHIN_RECONCILIATION_CONCURRENCY
    || 4
  );
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 1;
}

function getMirrorCallbackConcurrency() {
  const configured = Number(
    process.env.GHIN_MIRROR_CALLBACK_CONCURRENCY
    || process.env.GHIN_RECONCILIATION_CONCURRENCY
    || 3
  );
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 1;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getCacheWriteMaxAttempts() {
  const configured = Number(process.env.GHIN_CACHE_WRITE_MAX_ATTEMPTS || 3);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 3;
}

function isRetryableCacheWriteError(error) {
  const message = String(error?.message || '').toLowerCase();
  return (
    message.includes('deadlocked on lock resources')
    || message.includes('timeout: request failed to complete')
    || message.includes('request failed to complete in')
    || message.includes('etimeout')
  );
}

async function runWithCacheWriteRetry(courseId, operation) {
  const maxAttempts = getCacheWriteMaxAttempts();

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await runWithCacheWriteSlot(operation);
    } catch (error) {
      const shouldRetry = isRetryableCacheWriteError(error) && attempt < maxAttempts;
      if (!shouldRetry) {
        throw error;
      }

      logger.warn('Cache write failed, retrying', {
        courseId,
        attempt,
        maxAttempts,
        error: error.message
      });
      await sleep(250 * attempt);
    }
  }

  throw new Error(`Cache write failed after ${maxAttempts} attempts for course ${courseId}`);
}

function acquireCacheWriteSlot() {
  return new Promise((resolve) => {
    const tryAcquire = () => {
      const maxConcurrent = getCacheWriteConcurrency();
      if (cacheWritesInFlight < maxConcurrent) {
        cacheWritesInFlight += 1;
        resolve(() => {
          cacheWritesInFlight = Math.max(0, cacheWritesInFlight - 1);
          const next = cacheWriteWaiters.shift();
          if (next) {
            next();
          }
        });
        return;
      }

      cacheWriteWaiters.push(tryAcquire);
    };

    tryAcquire();
  });
}

async function runWithCacheWriteSlot(fn) {
  const release = await acquireCacheWriteSlot();
  try {
    return await fn();
  } finally {
    release();
  }
}

function acquireMirrorCallbackSlot() {
  return new Promise((resolve) => {
    const tryAcquire = () => {
      const maxConcurrent = getMirrorCallbackConcurrency();
      if (mirrorCallbacksInFlight < maxConcurrent) {
        mirrorCallbacksInFlight += 1;
        resolve(() => {
          mirrorCallbacksInFlight = Math.max(0, mirrorCallbacksInFlight - 1);
          const next = mirrorCallbackWaiters.shift();
          if (next) {
            next();
          }
        });
        return;
      }

      mirrorCallbackWaiters.push(tryAcquire);
    };

    tryAcquire();
  });
}

/** GolfDB's mirror callback URL from Key Vault; throws when it isn't loaded. (FP-126) */
function requireMirrorCallbackUrl() {
  const callbackUrl = process.env.GHIN_IMPORT_CALLBACK_URL;
  if (!callbackUrl) {
    throw new Error('GHIN_IMPORT_CALLBACK_URL is required for the GolfDB mirror callback.');
  }
  return callbackUrl;
}

async function runWithMirrorCallbackSlot(fn) {
  const waitStarted = Date.now();
  const release = await acquireMirrorCallbackSlot();
  const slotWaitMs = Date.now() - waitStarted;
  const callStarted = Date.now();
  let response;
  let error;
  try {
    response = await fn();
    return response;
  } catch (err) {
    error = err;
    throw err;
  } finally {
    release();
    const callMs = Date.now() - callStarted;
    const { host, pathname: path } = new URL(requireMirrorCallbackUrl());
    const ok = !error && Boolean(response?.ok);
    trackDependency(host, `POST ${path}`, callMs, ok, error ? 0 : (response?.status || 0), {
      type: 'HTTP',
      properties: { slotWaitMs: String(slotWaitMs), inFlightAfter: String(mirrorCallbacksInFlight) }
    });
    if (!ok || callMs + slotWaitMs >= 2000) {
      logger[ok ? 'warn' : 'error'](ok ? 'Slow GolfDB mirror callback' : 'GolfDB mirror callback failed', {
        path, status: response?.status, callMs, slotWaitMs, error: error?.message
      });
    }
  }
}

function normalizeMirrorGender(rawGender) {
  const g = String(rawGender || '').trim().toUpperCase();
  if (g === 'W' || g === 'F') return 'F';
  return 'M';
}

function buildMirrorPayload(course) {
  return {
    ghinCourseId: course.courseId,
    courseName: course.courseName,
    shortCourseName: course.shortCourseName || null,
    facilityName: course.facilityName || course.courseName || null,
    city: course.city || null,
    state: course.state || null,
    country: course.country || 'USA',
    facilityId: course.facilityId || null,
    // Must be deterministic for hash/no-op detection; never inject current time.
    sourceLastChangedAt: course.lastUpdatedUtc || null,
    tees: (course.tees || []).map((tee) => ({
      ghinTeeId: tee.teeId,
      teeName: tee.teeName,
      gender: normalizeMirrorGender(tee.gender),
      teeSetSide: tee.teeSetSide || 'All18',
      isDefault: tee.isDefault ? 1 : 0,
      courseRating18: tee.courseRating ?? null,
      slopeRating18: tee.slope ?? null,
      par18: tee.par ?? null,
      yardage18: tee.yardage ?? null,
      courseRatingF9: tee.courseRatingF9 ?? null,
      slopeRatingF9: tee.slopeRatingF9 ?? null,
      parF9: tee.parF9 ?? null,
      yardageF9: tee.yardageF9 ?? null,
      courseRatingB9: tee.courseRatingB9 ?? null,
      slopeRatingB9: tee.slopeRatingB9 ?? null,
      parB9: tee.parB9 ?? null,
      yardageB9: tee.yardageB9 ?? null,
      holes: (tee.holes || []).map((hole) => ({
        holeNumber: hole.holeNumber,
        par: hole.par,
        handicap: hole.handicap,
        yardage: hole.yardage
      }))
    }))
  };
}

function teeSortKey(tee) {
  return readGhinTeeId(tee.ghinTeeId);
}

// Align with golfmatch-api normalizeCoursePayload: tee order / hole order must not affect hash.
function orderStabilizeForHash(payload) {
  if (!payload || typeof payload !== 'object') {
    return payload;
  }

  const next = { ...payload };
  if (!Array.isArray(next.tees)) {
    return next;
  }

  next.tees = next.tees.map((tee) => {
    const t = { ...tee };
    if (Array.isArray(t.holes)) {
      t.holes = [...t.holes].sort((a, b) => Number(a.holeNumber) - Number(b.holeNumber));
    }
    return t;
  }).sort((a, b) => teeSortKey(a).localeCompare(teeSortKey(b)));

  return next;
}

function stableNormalize(value) {
  if (Array.isArray(value)) {
    return value.map(stableNormalize);
  }

  if (value && typeof value === 'object') {
    const sorted = {};
    Object.keys(value)
      .sort()
      .forEach((key) => {
        sorted[key] = stableNormalize(value[key]);
      });
    return sorted;
  }

  return value;
}

function hashPayload(payload) {
  const normalized = stableNormalize(orderStabilizeForHash(payload));
  const serialized = JSON.stringify(normalized);
  return crypto.createHash('sha256').update(serialized).digest('hex');
}

/** Hash input for the tee structure; both mirror payload builders always set ghinCourseId and a tees array. */
function buildTeeStructurePayload(payload) {
  readCourseId(payload.ghinCourseId);
  if (!Array.isArray(payload.tees)) {
    throw new Error(`Mirror payload for course ${payload.ghinCourseId} has no tees array`);
  }
  return {
    ghinCourseId: payload.ghinCourseId,
    tees: payload.tees
  };
}

function buildCacheUpsertPayload(courses, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const cacheSource = courseCachePolicy.resolveCacheSource(options.cacheSource, options);
  const isManualSource = String(cacheSource || '').trim().toUpperCase() === 'MANUAL';
  // Manual courses are not USGA day-ttl ratings; keep ExpiresAt far future so the
  // nightly ratings-expiry NULL job never clears their CR/Slope.
  const expiry = isManualSource
    ? (options.expiry instanceof Date ? options.expiry : new Date('9999-12-31T23:59:59.999Z'))
    : courseCachePolicy.computeCacheExpiresAt(now, options);

  const courseRows = [];
  const teeRows = [];
  const linkRows = [];
  const holeRows = [];
  const courseIds = [];
  const teeRowsById = new Map();
  const holeRowsByKey = new Map();

  for (const course of courses || []) {
    if (!course) {
      continue;
    }

    const mirrorPayload = buildMirrorPayload(course);
    const hashes = {
      payloadHash: hashPayload(mirrorPayload),
      teeStructureHash: hashPayload(buildTeeStructurePayload(mirrorPayload))
    };

    const courseId = String(course.courseId);
    courseIds.push(courseId);
    courseRows.push({
      courseId,
      facilityId: course.facilityId || null,
      facilityName: course.facilityName || course.courseName || null,
      courseName: course.courseName,
      shortCourseName: course.shortCourseName || null,
      city: course.city || null,
      state: course.state || null,
      country: course.country || 'USA',
      lastPayloadHash: hashes.payloadHash,
      lastTeeStructureHash: hashes.teeStructureHash
    });

    for (const tee of course.tees || []) {
      const teeId = String(tee.teeId);

      // USGA lists an 18-hole combo tee under both of its 9-hole courses. The physical tee
      // (side, gender, par, yardage, holes) is stored once; name, default flag and ratings
      // are per course on GHIN_CourseTees.
      linkRows.push({
        courseId,
        teeId,
        teeName: tee.teeName || null,
        isDefault: tee.isDefault ? 1 : 0,
        courseRating18: tee.courseRating ?? null,
        slopeRating18: tee.slope != null ? Math.round(tee.slope) : null,
        courseRatingF9: tee.courseRatingF9 ?? null,
        slopeRatingF9: tee.slopeRatingF9 != null ? Math.round(tee.slopeRatingF9) : null,
        courseRatingB9: tee.courseRatingB9,
        slopeRatingB9: tee.slopeRatingB9 != null ? Math.round(tee.slopeRatingB9) : null
      });

      const teeRow = {
        teeId,
        teeSetSide: tee.teeSetSide,
        gender: tee.gender,
        par18: tee.par != null ? Math.round(tee.par) : null,
        yardage18: tee.yardage != null ? Math.round(tee.yardage) : null,
        parF9: tee.parF9 != null ? Math.round(tee.parF9) : null,
        yardageF9: tee.yardageF9 != null ? Math.round(tee.yardageF9) : null,
        parB9: tee.parB9 != null ? Math.round(tee.parB9) : null,
        yardageB9: tee.yardageB9 != null ? Math.round(tee.yardageB9) : null
      };
      const existingTeeRow = teeRowsById.get(teeId);
      if (existingTeeRow) {
        if (JSON.stringify(existingTeeRow) !== JSON.stringify(teeRow)) {
          throw new Error(
            `GHIN tee ${teeId} is shared by more than one course in this batch but its physical data differs (course ${courseId})`
          );
        }
      } else {
        teeRowsById.set(teeId, teeRow);
        teeRows.push(teeRow);
      }

      for (const hole of tee.holes || []) {
        const holeRow = {
          teeId,
          holeNumber: hole.holeNumber,
          par: hole.par,
          handicap: hole.handicap,
          yardage: hole.yardage ?? 0
        };
        const holeKey = `${teeId}:${hole.holeNumber}`;
        const existingHoleRow = holeRowsByKey.get(holeKey);
        if (existingHoleRow) {
          if (!existingTeeRow) {
            throw new Error(`GHIN tee ${teeId} lists hole ${hole.holeNumber} more than once (course ${courseId})`);
          }
          if (JSON.stringify(existingHoleRow) !== JSON.stringify(holeRow)) {
            throw new Error(
              `GHIN tee ${teeId} hole ${hole.holeNumber} is shared by more than one course in this batch but differs (course ${courseId})`
            );
          }
        } else {
          holeRowsByKey.set(holeKey, holeRow);
          holeRows.push(holeRow);
        }
      }
    }
  }

  return {
    courseIds,
    courseRows,
    teeRows,
    linkRows,
    holeRows,
    cachedAt: now,
    expiresAt: expiry,
    cacheSource
  };
}

function buildSingleCourseCacheUpsertPayload(course, hashes = {}, options = {}) {
  const payload = buildCacheUpsertPayload([course], options);
  if (payload.courseRows.length > 0) {
    payload.courseRows[0].lastPayloadHash = hashes.payloadHash || payload.courseRows[0].lastPayloadHash;
    payload.courseRows[0].lastTeeStructureHash = hashes.teeStructureHash || payload.courseRows[0].lastTeeStructureHash;
  }
  return payload;
}

async function mergeCacheCourseHeaders(tx, payload) {
  const sql = database.sql;

  await tx.request()
    .input('coursesJson', sql.NVarChar(sql.MAX), JSON.stringify(payload.courseRows))
    .input('cachedAt', sql.DateTime2, payload.cachedAt)
    .input('expiresAt', sql.DateTime2, payload.expiresAt)
    .input('cacheSource', sql.NVarChar(50), payload.cacheSource)
    .query(`
      CREATE TABLE #StageCourses (
        CourseId VARCHAR(50) NOT NULL PRIMARY KEY,
        FacilityId VARCHAR(50) NULL,
        FacilityName NVARCHAR(200) NULL,
        CourseName NVARCHAR(200) NOT NULL,
        ShortCourseName NVARCHAR(200) NULL,
        City NVARCHAR(100) NULL,
        State VARCHAR(10) NULL,
        Country VARCHAR(10) NOT NULL,
        LastPayloadHash VARCHAR(64) NULL,
        LastTeeStructureHash VARCHAR(64) NULL
      );

      INSERT INTO #StageCourses (
        CourseId,
        FacilityId,
        FacilityName,
        CourseName,
        ShortCourseName,
        City,
        State,
        Country,
        LastPayloadHash,
        LastTeeStructureHash
      )
      SELECT
        src.courseId,
        src.facilityId,
        src.facilityName,
        src.courseName,
        src.shortCourseName,
        src.city,
        src.state,
        src.country,
        src.lastPayloadHash,
        src.lastTeeStructureHash
      FROM OPENJSON(@coursesJson)
      WITH (
        courseId VARCHAR(50) '$.courseId',
        facilityId VARCHAR(50) '$.facilityId',
        facilityName NVARCHAR(200) '$.facilityName',
        courseName NVARCHAR(200) '$.courseName',
        shortCourseName NVARCHAR(200) '$.shortCourseName',
        city NVARCHAR(100) '$.city',
        state VARCHAR(10) '$.state',
        country VARCHAR(10) '$.country',
        lastPayloadHash VARCHAR(64) '$.lastPayloadHash',
        lastTeeStructureHash VARCHAR(64) '$.lastTeeStructureHash'
      ) AS src;

      MERGE dbo.GHIN_Courses WITH (HOLDLOCK) AS target
      USING #StageCourses AS src
        ON target.CourseId = src.CourseId
      WHEN MATCHED THEN UPDATE SET
        FacilityId = src.FacilityId,
        FacilityName = src.FacilityName,
        CourseName = src.CourseName,
        ShortCourseName = src.ShortCourseName,
        City = src.City,
        State = src.State,
        Country = src.Country,
        CachedAt = @cachedAt,
        ExpiresAt = @expiresAt,
        CacheSource = @cacheSource,
        LastPayloadHash = src.LastPayloadHash,
        LastTeeStructureHash = src.LastTeeStructureHash,
        UpdatedAt = GETUTCDATE()
      WHEN NOT MATCHED THEN INSERT (
        CourseId,
        FacilityId,
        FacilityName,
        CourseName,
        ShortCourseName,
        City,
        State,
        Country,
        CachedAt,
        ExpiresAt,
        CacheSource,
        LastPayloadHash,
        LastTeeStructureHash
      )
      VALUES (
        src.CourseId,
        src.FacilityId,
        src.FacilityName,
        src.CourseName,
        src.ShortCourseName,
        src.City,
        src.State,
        src.Country,
        @cachedAt,
        @expiresAt,
        @cacheSource,
        src.LastPayloadHash,
        src.LastTeeStructureHash
      );
    `);
}

// Writes the staged courses' tees, course-tee links and holes. A tee shared by two courses
// (an 18-hole combo under both 9-hole courses) is written once; a tee is deleted only when no
// course links to it anymore.
async function mergeCacheCourseChildren(tx, payload) {
  const sql = database.sql;
  const result = await tx.request()
    .input('courseIdsJson', sql.NVarChar(sql.MAX), JSON.stringify(payload.courseIds))
    .input('teesJson', sql.NVarChar(sql.MAX), JSON.stringify(payload.teeRows))
    .input('linksJson', sql.NVarChar(sql.MAX), JSON.stringify(payload.linkRows))
    .input('holesJson', sql.NVarChar(sql.MAX), JSON.stringify(payload.holeRows))
    .input('cachedAt', sql.DateTime2, payload.cachedAt)
    .query(`
      DECLARE @TeesStartedAt DATETIME2 = SYSUTCDATETIME();

      CREATE TABLE #StageCourseIds (
        CourseId VARCHAR(50) NOT NULL PRIMARY KEY
      );

      CREATE TABLE #StageTees (
        TeeId VARCHAR(50) NOT NULL PRIMARY KEY,
        TeeSetSide VARCHAR(10) NOT NULL,
        Gender CHAR(1) NOT NULL,
        Par18 INT NULL,
        Yardage18 INT NULL,
        ParF9 INT NULL,
        YardageF9 INT NULL,
        ParB9 INT NULL,
        YardageB9 INT NULL
      );

      CREATE TABLE #StageLinks (
        CourseId VARCHAR(50) NOT NULL,
        TeeId VARCHAR(50) NOT NULL,
        TeeName NVARCHAR(100) NULL,
        IsDefault BIT NOT NULL,
        CourseRating18 DECIMAL(4,1) NULL,
        SlopeRating18 INT NULL,
        CourseRatingF9 DECIMAL(4,1) NULL,
        SlopeRatingF9 INT NULL,
        CourseRatingB9 DECIMAL(4,1) NULL,
        SlopeRatingB9 INT NULL,
        PRIMARY KEY (CourseId, TeeId)
      );

      CREATE TABLE #StageHoles (
        TeeId VARCHAR(50) NOT NULL,
        HoleNumber INT NOT NULL,
        Par INT NOT NULL,
        Handicap INT NOT NULL,
        Yardage INT NOT NULL,
        PRIMARY KEY (TeeId, HoleNumber)
      );

      CREATE TABLE #RemovedLinkTees (
        TeeId VARCHAR(50) NOT NULL
      );

      INSERT INTO #StageCourseIds (CourseId)
      SELECT [value]
      FROM OPENJSON(@courseIdsJson);

      INSERT INTO #StageTees (
        TeeId,
        TeeSetSide,
        Gender,
        Par18,
        Yardage18,
        ParF9,
        YardageF9,
        ParB9,
        YardageB9
      )
      SELECT
        src.teeId,
        src.teeSetSide,
        src.gender,
        src.par18,
        src.yardage18,
        src.parF9,
        src.yardageF9,
        src.parB9,
        src.yardageB9
      FROM OPENJSON(@teesJson)
      WITH (
        teeId VARCHAR(50) '$.teeId',
        teeSetSide VARCHAR(10) '$.teeSetSide',
        gender CHAR(1) '$.gender',
        par18 INT '$.par18',
        yardage18 INT '$.yardage18',
        parF9 INT '$.parF9',
        yardageF9 INT '$.yardageF9',
        parB9 INT '$.parB9',
        yardageB9 INT '$.yardageB9'
      ) AS src;

      INSERT INTO #StageLinks (
        CourseId,
        TeeId,
        TeeName,
        IsDefault,
        CourseRating18,
        SlopeRating18,
        CourseRatingF9,
        SlopeRatingF9,
        CourseRatingB9,
        SlopeRatingB9
      )
      SELECT
        src.courseId,
        src.teeId,
        src.teeName,
        src.isDefault,
        src.courseRating18,
        src.slopeRating18,
        src.courseRatingF9,
        src.slopeRatingF9,
        src.courseRatingB9,
        src.slopeRatingB9
      FROM OPENJSON(@linksJson)
      WITH (
        courseId VARCHAR(50) '$.courseId',
        teeId VARCHAR(50) '$.teeId',
        teeName NVARCHAR(100) '$.teeName',
        isDefault BIT '$.isDefault',
        courseRating18 DECIMAL(4,1) '$.courseRating18',
        slopeRating18 INT '$.slopeRating18',
        courseRatingF9 DECIMAL(4,1) '$.courseRatingF9',
        slopeRatingF9 INT '$.slopeRatingF9',
        courseRatingB9 DECIMAL(4,1) '$.courseRatingB9',
        slopeRatingB9 INT '$.slopeRatingB9'
      ) AS src;

      INSERT INTO #StageHoles (
        TeeId,
        HoleNumber,
        Par,
        Handicap,
        Yardage
      )
      SELECT
        src.teeId,
        src.holeNumber,
        src.par,
        src.handicap,
        src.yardage
      FROM OPENJSON(@holesJson)
      WITH (
        teeId VARCHAR(50) '$.teeId',
        holeNumber INT '$.holeNumber',
        par INT '$.par',
        handicap INT '$.handicap',
        yardage INT '$.yardage'
      ) AS src;

      UPDATE target
      SET
        TeeSetSide = src.TeeSetSide,
        Gender = src.Gender,
        Par18 = src.Par18,
        Yardage18 = src.Yardage18,
        ParF9 = src.ParF9,
        YardageF9 = src.YardageF9,
        ParB9 = src.ParB9,
        YardageB9 = src.YardageB9,
        CachedAt = @cachedAt,
        UpdatedAt = GETUTCDATE()
      FROM dbo.GHIN_Tees target WITH (UPDLOCK, HOLDLOCK)
      INNER JOIN #StageTees src
        ON src.TeeId = target.TeeId
      WHERE
        target.TeeSetSide <> src.TeeSetSide
        OR target.Gender <> src.Gender
        OR ISNULL(target.Par18, -1) <> ISNULL(src.Par18, -1)
        OR ISNULL(target.Yardage18, -1) <> ISNULL(src.Yardage18, -1)
        OR ISNULL(target.ParF9, -1) <> ISNULL(src.ParF9, -1)
        OR ISNULL(target.YardageF9, -1) <> ISNULL(src.YardageF9, -1)
        OR ISNULL(target.ParB9, -1) <> ISNULL(src.ParB9, -1)
        OR ISNULL(target.YardageB9, -1) <> ISNULL(src.YardageB9, -1);

      INSERT INTO dbo.GHIN_Tees (
        TeeId,
        TeeSetSide,
        Gender,
        Par18,
        Yardage18,
        ParF9,
        YardageF9,
        ParB9,
        YardageB9,
        CachedAt
      )
      SELECT
        src.TeeId,
        src.TeeSetSide,
        src.Gender,
        src.Par18,
        src.Yardage18,
        src.ParF9,
        src.YardageF9,
        src.ParB9,
        src.YardageB9,
        @cachedAt
      FROM #StageTees src
      LEFT JOIN dbo.GHIN_Tees target WITH (UPDLOCK, HOLDLOCK)
        ON target.TeeId = src.TeeId
      WHERE target.TeeId IS NULL;

      UPDATE target
      SET
        TeeName = src.TeeName,
        IsDefault = src.IsDefault,
        CourseRating18 = src.CourseRating18,
        SlopeRating18 = src.SlopeRating18,
        CourseRatingF9 = src.CourseRatingF9,
        SlopeRatingF9 = src.SlopeRatingF9,
        CourseRatingB9 = src.CourseRatingB9,
        SlopeRatingB9 = src.SlopeRatingB9,
        CachedAt = @cachedAt,
        UpdatedAt = GETUTCDATE()
      FROM dbo.GHIN_CourseTees target WITH (UPDLOCK, HOLDLOCK)
      INNER JOIN #StageLinks src
        ON src.CourseId = target.CourseId
       AND src.TeeId = target.TeeId
      WHERE
        ISNULL(target.TeeName, '') <> ISNULL(src.TeeName, '')
        OR target.IsDefault <> src.IsDefault
        OR ISNULL(target.CourseRating18, -1) <> ISNULL(src.CourseRating18, -1)
        OR ISNULL(target.SlopeRating18, -1) <> ISNULL(src.SlopeRating18, -1)
        OR ISNULL(target.CourseRatingF9, -1) <> ISNULL(src.CourseRatingF9, -1)
        OR ISNULL(target.SlopeRatingF9, -1) <> ISNULL(src.SlopeRatingF9, -1)
        OR ISNULL(target.CourseRatingB9, -1) <> ISNULL(src.CourseRatingB9, -1)
        OR ISNULL(target.SlopeRatingB9, -1) <> ISNULL(src.SlopeRatingB9, -1);

      INSERT INTO dbo.GHIN_CourseTees (
        CourseId,
        TeeId,
        TeeName,
        IsDefault,
        CourseRating18,
        SlopeRating18,
        CourseRatingF9,
        SlopeRatingF9,
        CourseRatingB9,
        SlopeRatingB9,
        CachedAt
      )
      SELECT
        src.CourseId,
        src.TeeId,
        src.TeeName,
        src.IsDefault,
        src.CourseRating18,
        src.SlopeRating18,
        src.CourseRatingF9,
        src.SlopeRatingF9,
        src.CourseRatingB9,
        src.SlopeRatingB9,
        @cachedAt
      FROM #StageLinks src
      LEFT JOIN dbo.GHIN_CourseTees target WITH (UPDLOCK, HOLDLOCK)
        ON target.CourseId = src.CourseId
       AND target.TeeId = src.TeeId
      WHERE target.TeeId IS NULL;

      DECLARE @TeesDurationMs INT = DATEDIFF(MILLISECOND, @TeesStartedAt, SYSUTCDATETIME());
      DECLARE @HolesStartedAt DATETIME2 = SYSUTCDATETIME();

      UPDATE target
      SET
        Par = src.Par,
        Handicap = src.Handicap,
        Yardage = src.Yardage
      FROM dbo.GHIN_Holes target WITH (UPDLOCK, HOLDLOCK)
      INNER JOIN #StageHoles src
        ON src.TeeId = target.TeeId
       AND src.HoleNumber = target.HoleNumber
      WHERE
        target.Par <> src.Par
        OR target.Handicap <> src.Handicap
        OR target.Yardage <> src.Yardage;

      INSERT INTO dbo.GHIN_Holes (
        TeeId,
        HoleNumber,
        Par,
        Handicap,
        Yardage
      )
      SELECT
        src.TeeId,
        src.HoleNumber,
        src.Par,
        src.Handicap,
        src.Yardage
      FROM #StageHoles src
      LEFT JOIN dbo.GHIN_Holes target WITH (UPDLOCK, HOLDLOCK)
        ON target.TeeId = src.TeeId
       AND target.HoleNumber = src.HoleNumber
      WHERE target.TeeId IS NULL;

      DELETE target
      FROM dbo.GHIN_Holes target
      INNER JOIN #StageTees stagedTees
        ON stagedTees.TeeId = target.TeeId
      LEFT JOIN #StageHoles src
        ON src.TeeId = target.TeeId
       AND src.HoleNumber = target.HoleNumber
      WHERE src.TeeId IS NULL;

      DELETE target
      OUTPUT deleted.TeeId INTO #RemovedLinkTees (TeeId)
      FROM dbo.GHIN_CourseTees target
      INNER JOIN #StageCourseIds courseIds
        ON courseIds.CourseId = target.CourseId
      LEFT JOIN #StageLinks src
        ON src.CourseId = target.CourseId
       AND src.TeeId = target.TeeId
      WHERE src.TeeId IS NULL;

      DELETE target
      FROM dbo.GHIN_Tees target WITH (UPDLOCK, HOLDLOCK)
      INNER JOIN (SELECT DISTINCT TeeId FROM #RemovedLinkTees) removed
        ON removed.TeeId = target.TeeId
      WHERE NOT EXISTS (
        SELECT 1
        FROM dbo.GHIN_CourseTees remaining WITH (UPDLOCK, HOLDLOCK)
        WHERE remaining.TeeId = target.TeeId
      );

      DECLARE @HolesDurationMs INT = DATEDIFF(MILLISECOND, @HolesStartedAt, SYSUTCDATETIME());

      SELECT
        @TeesDurationMs AS teesDurationMs,
        @HolesDurationMs AS holesDurationMs;
    `);

  const timings = result.recordset?.[0] || {};

  return {
    teesDurationMs: Number(timings.teesDurationMs || 0),
    holesDurationMs: Number(timings.holesDurationMs || 0)
  };
}

function validateCourseMirrorShape(course) {
  const courseId = readCourseId(course.courseId);
  const courseName = String(course?.courseName || '').trim();
  const tees = Array.isArray(course?.tees) ? course.tees : [];

  if (!courseName) {
    throw new Error(`Course ${courseId} missing required field: courseName`);
  }

  if (!tees.length) {
    throw new Error(`Course ${courseId} missing required field: tees[]`);
  }

  tees.forEach((tee, teeIndex) => {
    readId(tee.teeId, `Course ${courseId} tees[${teeIndex}] ghinTeeId`);
    const teeName = String(tee?.teeName || '').trim();
    const holes = Array.isArray(tee?.holes) ? tee.holes : [];
    const seenHoleNumbers = new Set();

    if (!teeName) {
      throw new Error(`Course ${courseId} tees[${teeIndex}] missing teeName`);
    }

    if (!holes.length) {
      throw new Error(`Course ${courseId} tees[${teeIndex}] missing holes[]`);
    }

    // A playable tee has exactly 9 or 18 holes (Hold2, 2026-10-13). Partial
    // tees are dropped by the tee-level import prep and reported as partial.
    if (holes.length !== 9 && holes.length !== 18) {
      throw new Error(`Course ${courseId} tees[${teeIndex}] has ${holes.length} holes; expected 9 or 18`);
    }

    holes.forEach((hole, holeIndex) => {
      const holeNumber = Number(hole?.holeNumber);
      const par = Number(hole?.par);

      if (!Number.isFinite(holeNumber) || !Number.isFinite(par)) {
        throw new Error(`Course ${courseId} tees[${teeIndex}].holes[${holeIndex}] missing holeNumber/par`);
      }

      if (holeNumber < 1 || holeNumber > 18) {
        throw new Error(`Course ${courseId} tees[${teeIndex}].holes[${holeIndex}] has invalid holeNumber ${holeNumber}`);
      }

      if (seenHoleNumbers.has(holeNumber)) {
        throw new Error(`Course ${courseId} tees[${teeIndex}] has duplicate holeNumber ${holeNumber}`);
      }

      seenHoleNumbers.add(holeNumber);

      if (par < 2 || par > 7) {
        throw new Error(`Course ${courseId} tees[${teeIndex}].holes[${holeIndex}] has invalid par ${par}`);
      }
    });
  });
}

function validateCourseHoleHandicaps(course) {
  const missing = [];

  for (const tee of course?.tees || []) {
    for (const hole of tee?.holes || []) {
      if (hole?.handicap == null) {
        missing.push({
          teeId: tee.teeId,
          teeName: tee.teeName,
          holeNumber: hole.holeNumber
        });
      }
    }
  }

  if (!missing.length) {
    return;
  }

  const teeIds = Array.from(new Set(missing.map((item) => item.teeId))).length;
  const sample = missing.slice(0, 5)
    .map((item) => `${item.teeId}:${item.holeNumber}`)
    .join(', ');

  throw new Error(
    `GHIN course ${course.courseId} is missing hole handicap/allocation data for ${missing.length} hole rows across ${teeIds} tee set(s). Sample: ${sample}`
  );
}

const COURSE_VALIDATION_FAILED_CODE = 'COURSE_VALIDATION_FAILED';

function validateCourseForSync(course) {
  try {
    validateCourseMirrorShape(course);
    validateCourseHoleHandicaps(course);
  } catch (error) {
    error.code = COURSE_VALIDATION_FAILED_CODE;
    throw error;
  }
}

async function ensureCacheTables() {
  if (cacheTablesEnsured) {
    return;
  }

  await database.query(`
    IF OBJECT_ID('dbo.GHIN_Courses', 'U') IS NULL
      THROW 50010, 'CacheDB table missing: dbo.GHIN_Courses.', 1;

    IF OBJECT_ID('dbo.GHIN_Tees', 'U') IS NULL
      THROW 50011, 'CacheDB table missing: dbo.GHIN_Tees.', 1;

    IF OBJECT_ID('dbo.GHIN_Holes', 'U') IS NULL
      THROW 50012, 'CacheDB table missing: dbo.GHIN_Holes.', 1;

    IF OBJECT_ID('dbo.GHIN_CourseTees', 'U') IS NULL
      THROW 50013, 'CacheDB table missing: dbo.GHIN_CourseTees (run cache-db migration 007).', 1;
  `);

  cacheTablesEnsured = true;
}

async function getCachedCourseHashes(courseId) {
  const sql = database.sql;
  const rows = await database.query(
    `SELECT LastPayloadHash AS lastPayloadHash, LastTeeStructureHash AS lastTeeStructureHash
     FROM dbo.GHIN_Courses
     WHERE CourseId = @courseId`,
    { courseId: { type: sql.VarChar(50), value: courseId } }
  );

  if (!rows.length) {
    return null;
  }

  return {
    payloadHash: rows[0].lastPayloadHash || null,
    teeStructureHash: rows[0].lastTeeStructureHash || null
  };
}

// One round trip for everything a course load reads from the cache: the course row (with its
// expiry), every tee with its ratings, and every hole. (Freshness, the ratings check and the
// three payload reads used to be five separate trips, 0.3 to 0.7 s each on the Basic-tier cache DB.)
const COURSE_CACHE_SNAPSHOT_SQL = `SELECT
        CourseId AS courseId,
        CourseName AS courseName,
        ShortCourseName AS shortCourseName,
        FacilityName AS facilityName,
        City AS city,
        State AS state,
        Country AS country,
        FacilityId AS facilityId,
        UpdatedAt AS updatedAt,
        ExpiresAt AS expiresAt,
        CachedAt AS cachedAt,
        CacheSource AS cacheSource
     FROM dbo.GHIN_Courses
     WHERE CourseId = @courseId;

     SELECT
        t.TeeId AS teeId,
        ct.TeeName AS teeName,
        t.Gender AS gender,
        t.TeeSetSide AS teeSetSide,
        ct.IsDefault AS isDefault,
        ct.CourseRating18 AS courseRating18,
        ct.SlopeRating18 AS slopeRating18,
        t.Par18 AS par18,
        t.Yardage18 AS yardage18,
        ct.CourseRatingF9 AS courseRatingF9,
        ct.SlopeRatingF9 AS slopeRatingF9,
        t.ParF9 AS parF9,
        t.YardageF9 AS yardageF9,
        ct.CourseRatingB9 AS courseRatingB9,
        ct.SlopeRatingB9 AS slopeRatingB9,
        t.ParB9 AS parB9,
        t.YardageB9 AS yardageB9
     FROM dbo.GHIN_CourseTees ct
       INNER JOIN dbo.GHIN_Tees t ON t.TeeId = ct.TeeId
     WHERE ct.CourseId = @courseId
     ORDER BY t.TeeId;

     SELECT
        ct.TeeId AS teeId,
        h.HoleNumber AS holeNumber,
        h.Par AS par,
        h.Handicap AS handicap,
        h.Yardage AS yardage
     FROM dbo.GHIN_Holes h
       INNER JOIN dbo.GHIN_CourseTees ct ON ct.TeeId = h.TeeId
     WHERE ct.CourseId = @courseId
     ORDER BY ct.TeeId, h.HoleNumber;`;

async function readCourseCacheSnapshot(courseId) {
  const sql = database.sql;
  const [courses, tees, allHoles] = await database.queryRecordsets(
    COURSE_CACHE_SNAPSHOT_SQL,
    { courseId: { type: sql.VarChar(50), value: String(courseId) } }
  );
  if (!courses.length) {
    return { exists: false, courseRow: null, tees: [], allHoles: [] };
  }
  return { exists: true, courseRow: courses[0], tees, allHoles };
}

// Same test as courseHasCachedRatings: any of the six stored rating columns is set.
function cachedTeeRowHasRatings(tee) {
  return tee.courseRating18 !== null
    || tee.slopeRating18 !== null
    || tee.courseRatingF9 !== null
    || tee.slopeRatingF9 !== null
    || tee.courseRatingB9 !== null
    || tee.slopeRatingB9 !== null;
}

async function buildMirrorPayloadFromCache(courseId) {
  const snapshot = await readCourseCacheSnapshot(courseId);
  return mirrorPayloadFromCacheSnapshot(snapshot);
}

function mirrorPayloadFromCacheSnapshot(snapshot) {
  if (!snapshot.exists) {
    return null;
  }

  const course = snapshot.courseRow;
  const { tees, allHoles } = snapshot;
  // Every cached tee starts with its own (possibly empty) hole list; holes are read for these tees only.
  const holesByTee = new Map(tees.map((tee) => [String(tee.teeId), []]));

  for (const hole of allHoles) {
    const teeHoles = holesByTee.get(String(hole.teeId));
    if (!teeHoles) {
      throw new Error(`Cached hole row for tee ${hole.teeId} on course ${course.courseId} has no GHIN_Tees row`);
    }
    teeHoles.push({
      holeNumber: hole.holeNumber,
      par: hole.par,
      handicap: hole.handicap,
      yardage: hole.yardage
    });
  }

  return {
    ghinCourseId: String(course.courseId),
    courseName: course.courseName,
    shortCourseName: course.shortCourseName,
    facilityName: course.facilityName || course.courseName || null,
    city: course.city,
    state: course.state,
    country: course.country,
    facilityId: course.facilityId,
    // Cache schema does not persist an external source timestamp today.
    // Keep this null to avoid false hash drift between incoming and cached payloads.
    sourceLastChangedAt: null,
    tees: tees.map((tee) => ({
      ghinTeeId: String(tee.teeId),
      teeName: tee.teeName,
      gender: normalizeMirrorGender(tee.gender),
      teeSetSide: tee.teeSetSide,
      isDefault: tee.isDefault ? 1 : 0,
      courseRating18: tee.courseRating18,
      slopeRating18: tee.slopeRating18,
      par18: tee.par18,
      yardage18: tee.yardage18,
      courseRatingF9: tee.courseRatingF9,
      slopeRatingF9: tee.slopeRatingF9,
      parF9: tee.parF9,
      yardageF9: tee.yardageF9,
      courseRatingB9: tee.courseRatingB9,
      slopeRatingB9: tee.slopeRatingB9,
      parB9: tee.parB9,
      yardageB9: tee.yardageB9,
      holes: holesByTee.get(String(tee.teeId)).map((hole) => ({
        holeNumber: hole.holeNumber,
        par: hole.par,
        handicap: hole.handicap,
        yardage: hole.yardage
      }))
    }))
  };
}

async function upsertCourseToCache(course, hashes = {}, options = {}) {
  const pool = await database.connect();
  if (!pool) {
    throw new Error('Cache DB is not configured. Cannot process course webhook.');
  }

  await ensureCacheTables();

  const sql = database.sql;
  const tx = new sql.Transaction(pool);
  await tx.begin();

  const now = new Date();
  const expiry = courseCachePolicy.computeCacheExpiresAt(now, options);
  const payload = buildSingleCourseCacheUpsertPayload(course, hashes, {
    now,
    expiry,
    cacheSource: courseCachePolicy.resolveCacheSource(options.cacheSource, options)
  });

  try {
    await mergeCacheCourseHeaders(tx, payload);
    await mergeCacheCourseChildren(tx, payload);

    await tx.commit();
  } catch (error) {
    try {
      await tx.rollback();
    } catch {
      // ignore rollback errors when already completed
    }
    throw error;
  }
}

async function bulkUpsertCoursesToCache(courses, options = {}) {
  if (!Array.isArray(courses) || courses.length === 0) {
    return {
      status: 'no-op',
      courseCount: 0,
      teeCount: 0,
      holeCount: 0,
      timings: {
        buildPayloadDurationMs: 0,
        coursesMergeDurationMs: 0,
        teesMergeDurationMs: 0,
        holesMergeDurationMs: 0,
        commitDurationMs: 0,
        totalDurationMs: 0
      }
    };
  }

  const startedAtMs = Date.now();
  const buildPayloadStartedAtMs = Date.now();
  const payload = buildCacheUpsertPayload(courses, options);
  const buildPayloadDurationMs = Date.now() - buildPayloadStartedAtMs;
  const batchLabel = payload.courseIds.length === 1
    ? payload.courseIds[0]
    : `batch:${payload.courseIds[0]}-${payload.courseIds[payload.courseIds.length - 1]}`;

  return runWithCacheWriteRetry(batchLabel, async () => {
    const pool = await database.connect();
    if (!pool) {
      throw new Error('Cache DB is not configured. Cannot process course batch.');
    }

    await ensureCacheTables();

    const sql = database.sql;
    const tx = new sql.Transaction(pool);
    await tx.begin();

    try {
      const coursesMergeStartedAtMs = Date.now();
      await mergeCacheCourseHeaders(tx, payload);
      const coursesMergeDurationMs = Date.now() - coursesMergeStartedAtMs;

      const childMergeTimings = await mergeCacheCourseChildren(tx, payload);
      const teesMergeDurationMs = childMergeTimings.teesDurationMs;
      const holesMergeDurationMs = childMergeTimings.holesDurationMs;
      const commitStartedAtMs = Date.now();
      await tx.commit();
      const commitDurationMs = Date.now() - commitStartedAtMs;

      return {
        status: 'updated',
        courseCount: payload.courseRows.length,
        teeCount: payload.teeRows.length,
        holeCount: payload.holeRows.length,
        timings: {
          buildPayloadDurationMs,
          coursesMergeDurationMs,
          teesMergeDurationMs,
          holesMergeDurationMs,
          commitDurationMs,
          totalDurationMs: Date.now() - startedAtMs
        }
      };
    } catch (error) {
      try {
        await tx.rollback();
      } catch {
        // ignore rollback errors when already completed
      }
      throw error;
    }
  });
}

async function upsertCourseHeaderToCache(course, hashes = {}, options = {}) {
  await ensureCacheTables();

  const sql = database.sql;
  const now = new Date();
  const expiry = courseCachePolicy.computeCacheExpiresAt(now, options);

  await database.query(
    `UPDATE dbo.GHIN_Courses
     SET FacilityId = @facilityId,
         FacilityName = @facilityName,
         CourseName = @courseName,
         ShortCourseName = @shortCourseName,
         City = @city,
         State = @state,
         Country = @country,
         CachedAt = @cachedAt,
         ExpiresAt = @expiresAt,
         CacheSource = @cacheSource,
         LastPayloadHash = @lastPayloadHash,
         LastTeeStructureHash = @lastTeeStructureHash,
         UpdatedAt = GETUTCDATE()
     WHERE CourseId = @courseId`,
    {
      courseId: { type: sql.VarChar(50), value: course.courseId },
      facilityId: { type: sql.VarChar(50), value: course.facilityId || null },
      facilityName: { type: sql.NVarChar(200), value: course.facilityName || course.courseName || null },
      courseName: { type: sql.NVarChar(200), value: course.courseName },
      shortCourseName: { type: sql.NVarChar(200), value: course.shortCourseName || null },
      city: { type: sql.NVarChar(100), value: course.city || null },
      state: { type: sql.VarChar(10), value: course.state || null },
      country: { type: sql.VarChar(10), value: course.country || 'USA' },
      cachedAt: { type: sql.DateTime2, value: now },
      expiresAt: { type: sql.DateTime2, value: expiry },
      cacheSource: { type: sql.NVarChar(50), value: courseCachePolicy.resolveCacheSource(options.cacheSource, options) },
      lastPayloadHash: { type: sql.VarChar(64), value: hashes.payloadHash || null },
      lastTeeStructureHash: { type: sql.VarChar(64), value: hashes.teeStructureHash || null }
    }
  );
}

async function syncMirrorForCourse(course) {
  const callbackUrl = requireMirrorCallbackUrl();
  const callbackApiKey = process.env.GHIN_MIDDLEWARE_API_KEY;

  if (!callbackApiKey) {
    throw new Error('GHIN_MIDDLEWARE_API_KEY is required for mirror callback auth.');
  }

  const payload = buildMirrorPayload(course);
  const maxAttempts = Math.max(1, Number(process.env.GHIN_MIRROR_CALLBACK_MAX_ATTEMPTS || 2));

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await runWithMirrorCallbackSlot(async () => fetch(callbackUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': callbackApiKey
      },
      body: JSON.stringify(payload)
    }));

    const isRetryable = !response.ok && response.status >= 500 && attempt < maxAttempts;
    if (!isRetryable) {
      return readCallbackReply(response, 'Mirror callback');
    }

    logger.warn('Mirror callback failed, retrying', {
      courseId: course.courseId,
      attempt,
      maxAttempts,
      status: response.status
    });
    await sleep(250 * attempt);
  }

  throw new Error('Mirror callback failed after retries.');
}

async function processCourseSync(course, options = {}) {
  const detectNoop = options.detectNoop !== false;
  const syncMirror = options.syncMirror !== false;
  const startedAtMs = Date.now();
  const timings = {
    validationDurationMs: 0,
    noopDetectionDurationMs: 0,
    upsertDurationMs: 0,
    mirrorDurationMs: 0,
    totalDurationMs: 0
  };

  let specialImport = null;

  function finalizeResult(result) {
    return {
      ...result,
      ...(specialImport ? { partial: Boolean(specialImport.prunedTeeCount), specialImport } : {}),
      timings: {
        ...timings,
        totalDurationMs: Date.now() - startedAtMs
      }
    };
  }

  recordReceived();

  try {
    const validationStartedAtMs = Date.now();
    // Tee-level preparation (hand-reviewed overrides, duplicate-hole fix, and
    // dropping only invalid tees) shared with the backfill script. Throws only
    // when no complete tee is left.
    const prepared = await prepareCourseForImport(course, validateCourseForSync, { client: usaGhinApiClient });
    course = prepared.course;
    specialImport = prepared.specialImport || null;
    timings.validationDurationMs = Date.now() - validationStartedAtMs;

    const incomingPayload = buildMirrorPayload(course);
    const incomingHash = hashPayload(incomingPayload);
    const incomingTeeStructureHash = hashPayload(buildTeeStructurePayload(incomingPayload));
    const incomingHashes = {
      payloadHash: incomingHash,
      teeStructureHash: incomingTeeStructureHash
    };
    let cachedPayload = null;
    let useHeaderOnlyUpsert = false;

    await ensureCacheTables();

    if (detectNoop) {
      const noopDetectionStartedAtMs = Date.now();
      const cachedHashes = await getCachedCourseHashes(course.courseId);
      const hashesMissingFromCache = !cachedHashes?.payloadHash || !cachedHashes?.teeStructureHash;
      cachedPayload = await buildMirrorPayloadFromCache(course.courseId);

      let cachedHash = null;
      let cachedTeeStructureHash = null;

      if (cachedPayload) {
        cachedHash = hashPayload(cachedPayload);
        cachedTeeStructureHash = hashPayload(buildTeeStructurePayload(cachedPayload));
      }

      if (cachedHash === incomingHash) {
        if (hashesMissingFromCache || courseCachePolicy.isDayTtlMode() || options.fromWebhook || options.fromRecon || options.cacheSource) {
          await upsertCourseHeaderToCache(course, incomingHashes, {
            cacheSource: options.cacheSource,
            fromWebhook: Boolean(options.fromWebhook),
            fromRecon: Boolean(options.fromRecon)
          });
        }

        recordProcessedNochange();
        logger.info('Course webhook sync skipped (no-op hash match)', {
          courseId: course.courseId,
          hash: incomingHash
        });

        timings.noopDetectionDurationMs = Date.now() - noopDetectionStartedAtMs;

        return finalizeResult({
          status: 'nochange',
          skipped: true,
          reason: 'hash_match',
          hash: incomingHash
        });
      }

      if (cachedTeeStructureHash && cachedTeeStructureHash === incomingTeeStructureHash) {
        useHeaderOnlyUpsert = true;
      }

      if (!cachedPayload) {
        if (cachedHashes?.payloadHash && cachedHashes.payloadHash === incomingHash) {
          if (hashesMissingFromCache || courseCachePolicy.isDayTtlMode() || options.fromWebhook || options.fromRecon || options.cacheSource) {
            await upsertCourseHeaderToCache(course, incomingHashes, {
              cacheSource: options.cacheSource,
              fromWebhook: Boolean(options.fromWebhook),
              fromRecon: Boolean(options.fromRecon)
            });
          }

          recordProcessedNochange();
          logger.info('Course webhook sync skipped (no-op hash match)', {
            courseId: course.courseId,
            hash: incomingHash
          });

          timings.noopDetectionDurationMs = Date.now() - noopDetectionStartedAtMs;

          return finalizeResult({
            status: 'nochange',
            skipped: true,
            reason: 'hash_match',
            hash: incomingHash
          });
        }

        if (!useHeaderOnlyUpsert && cachedHashes?.teeStructureHash) {
          useHeaderOnlyUpsert = cachedHashes.teeStructureHash === incomingTeeStructureHash;
        }
      }

      timings.noopDetectionDurationMs = Date.now() - noopDetectionStartedAtMs;
    }

    const upsertStartedAtMs = Date.now();
    const writeOptions = {
      cacheSource: options.cacheSource,
      fromWebhook: Boolean(options.fromWebhook),
      fromRecon: Boolean(options.fromRecon)
    };
    await runWithCacheWriteRetry(course.courseId, async () => {
      if (useHeaderOnlyUpsert) {
        await upsertCourseHeaderToCache(course, incomingHashes, writeOptions);
      } else {
        await upsertCourseToCache(course, incomingHashes, writeOptions);
      }
    });
    timings.upsertDurationMs = Date.now() - upsertStartedAtMs;

    let mirrorResult = null;

    if (syncMirror) {
      const mirrorStartedAtMs = Date.now();
      mirrorResult = await syncMirrorForCourse(course);
      timings.mirrorDurationMs = Date.now() - mirrorStartedAtMs;
    }

    recordProcessedUpdated();

    logger.info('Course webhook sync completed', {
      courseId: course.courseId,
      teeCount: Array.isArray(course.tees) ? course.tees.length : 0,
      mirrorStatus: syncMirror ? (mirrorResult?.status || 'ok') : 'skipped',
      hash: incomingHash,
      upsertMode: useHeaderOnlyUpsert ? 'header-only' : 'full',
      upsertDurationMs: timings.upsertDurationMs,
      mirrorDurationMs: timings.mirrorDurationMs,
      totalDurationMs: Date.now() - startedAtMs
    });

    return finalizeResult({
      status: syncMirror ? (mirrorResult?.status || 'updated') : 'cache-updated',
      skipped: false,
      hash: incomingHash,
      upsertMode: useHeaderOnlyUpsert ? 'header-only' : 'full',
      mirror: mirrorResult,
      mirrorSkipped: !syncMirror
    });
  } catch (error) {
    recordFailed();
    error.syncTimings = {
      ...timings,
      totalDurationMs: Date.now() - startedAtMs
    };
    throw error;
  }
}

async function reconcileCourses(courseIds, options = {}) {
  const summary = await reconcileCoursesInternal(courseIds, { recordRun: true });

  await persistReconciliationRun(summary, {
    runContext: options.runContext || 'api-explicit'
  });

  return summary;
}

async function reconcileCoursesInternal(courseIds, options = {}) {
  if (!Array.isArray(courseIds)) {
    throw new Error('Course reconciliation needs an array of course ids');
  }
  const ids = Array.from(new Set(courseIds.map(readCourseId)));
  const concurrency = Number.isFinite(options.concurrency)
    ? Math.max(1, Math.floor(options.concurrency))
    : Math.max(1, Math.floor(Number(process.env.GHIN_RECONCILIATION_CONCURRENCY || 3)));

  const summary = {
    requested: ids.length,
    updated: 0,
    nochange: 0,
    notFound: 0,
    failed: 0,
    results: []
  };

  logger.info('Reconciliation batch started', {
    requested: ids.length,
    concurrency
  });

  let cursor = 0;

  async function runWorker() {
    while (true) {
      const currentIndex = cursor;
      cursor += 1;

      if (currentIndex >= ids.length) {
        return;
      }

      const courseId = ids[currentIndex];
    const courseStartedAtMs = Date.now();
    try {
      logger.info('Reconciliation course started', { courseId });

      const fetchStartedAtMs = Date.now();
      const course = await usaGhinApiClient.getCourse(courseId);
      const fetchDurationMs = Date.now() - fetchStartedAtMs;

      if (!course) {
        summary.notFound += 1;
        summary.results.push({ courseId, status: 'not_found' });
        logger.warn('Reconciliation course not found', {
          courseId,
          fetchDurationMs,
          totalDurationMs: Date.now() - courseStartedAtMs
        });
        continue;
      }

      const syncStartedAtMs = Date.now();
      const result = await processCourseSync(course, { detectNoop: true });
      const syncDurationMs = Date.now() - syncStartedAtMs;
      if (result.skipped) {
        summary.nochange += 1;
      } else {
        summary.updated += 1;
      }

      summary.results.push({
        courseId,
        status: result.status,
        skipped: Boolean(result.skipped),
        hash: result.hash
      });

      logger.info('Reconciliation course completed', {
        courseId,
        status: result.status,
        skipped: Boolean(result.skipped),
        fetchDurationMs,
        syncDurationMs,
        totalDurationMs: Date.now() - courseStartedAtMs
      });
    } catch (error) {
      summary.failed += 1;
      summary.results.push({ courseId, status: 'failed', error: error.message });
      logger.error('Reconciliation course failed', {
        courseId,
        totalDurationMs: Date.now() - courseStartedAtMs,
        error: error.message
      });
    }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, ids.length)) }, () => runWorker());
  await Promise.all(workers);

  if (options.recordRun !== false) {
    recordReconciliationRun(summary);
  }

  logger.info('Reconciliation batch completed', {
    requested: summary.requested,
    updated: summary.updated,
    nochange: summary.nochange,
    notFound: summary.notFound,
    failed: summary.failed,
    concurrency
  });

  return summary;
}

async function getReconciliationCandidateCourseIds(options = {}) {
  const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset)) : 0;
  const batchSize = Number.isFinite(options.batchSize) ? Math.max(1, Math.floor(options.batchSize)) : 100;
  const sql = database.sql;

  const rows = await database.query(
    `SELECT CourseId AS courseId
     FROM dbo.GHIN_Courses
     WHERE UPPER(LTRIM(RTRIM(CacheSource))) <> 'MANUAL'
     ORDER BY TRY_CONVERT(BIGINT, CourseId), CourseId
     OFFSET @offset ROWS FETCH NEXT @batchSize ROWS ONLY`,
    {
      offset: { type: sql.Int, value: offset },
      batchSize: { type: sql.Int, value: batchSize }
    }
  );

  const courseIds = rows.map((r) => String(r.courseId)).filter(Boolean);

  return {
    courseIds,
    offsetUsed: offset,
    nextOffset: offset + courseIds.length,
    wrapped: false,
    hasMore: courseIds.length === batchSize
  };
}

async function reconcileAllCandidates(options = {}) {
  if (courseCachePolicy.isDayTtlMode()) {
    const allow = String(process.env.GHIN_ALLOW_FULL_RECON || '').trim().toLowerCase();
    if (!(allow === '1' || allow === 'true' || allow === 'yes')) {
      const error = new Error('Full-catalog reconciliation is disabled while GHIN_COURSE_CACHE_MODE=day-ttl. Set GHIN_ALLOW_FULL_RECON=1 only for Hold2-approved recovery.');
      error.code = 'FULL_RECON_DISABLED_IN_DAY_TTL';
      throw error;
    }
    logger.warn('Full-catalog reconciliation running under day-ttl with GHIN_ALLOW_FULL_RECON override', {
      runContext: options.runContext || null
    });
  }
  const batchSize = Number.isFinite(options.batchSize)
    ? Math.max(1, Math.floor(options.batchSize))
    : 100;

  const startedAt = Date.now();
  const maxDurationMs = Number.isFinite(options.maxDurationMs) && options.maxDurationMs > 0
    ? Math.floor(options.maxDurationMs)
    : 0;

  let offset = Number.isFinite(options.startOffset) ? Math.max(0, Math.floor(options.startOffset)) : 0;
  let completed = true;

  const aggregate = {
    requested: 0,
    updated: 0,
    nochange: 0,
    notFound: 0,
    failed: 0,
    results: []
  };

  while (true) {
    const candidates = await getReconciliationCandidateCourseIds({ offset, batchSize });
    if (!candidates.courseIds.length) {
      break;
    }

    const summary = await reconcileCoursesInternal(candidates.courseIds, {
      recordRun: false,
      concurrency: options.concurrency
    });
    aggregate.requested += summary.requested;
    aggregate.updated += summary.updated;
    aggregate.nochange += summary.nochange;
    aggregate.notFound += summary.notFound;
    aggregate.failed += summary.failed;
    aggregate.results.push(...summary.results);

    offset = candidates.nextOffset;

    if (maxDurationMs > 0 && Date.now() - startedAt >= maxDurationMs) {
      completed = false;
      break;
    }
  }

  const finalSummary = {
    ...aggregate,
    mode: 'full-sweep',
    batchSize,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    completed,
    resumeOffset: completed ? 0 : offset
  };

  recordReconciliationRun(finalSummary);

  await persistReconciliationRun(finalSummary, {
    runContext: options.runContext || 'api-full-sweep'
  });

  return finalSummary;
}

async function getCachedCourseFreshness(courseId) {
  const sql = database.sql;
  const rows = await database.query(
    `SELECT CourseId AS courseId, ExpiresAt AS expiresAt, CachedAt AS cachedAt, CacheSource AS cacheSource
     FROM dbo.GHIN_Courses
     WHERE CourseId = @courseId`,
    { courseId: { type: sql.VarChar(50), value: String(courseId) } }
  );
  if (!rows.length) {
    return { exists: false, fresh: false, row: null };
  }
  const row = rows[0];
  return { exists: true, fresh: courseCachePolicy.isCacheFresh(row), row };
}

async function markCourseCacheInvalidated(courseId) {
  await ensureCacheTables();
  const sql = database.sql;
  const now = new Date();
  await database.query(
    `UPDATE dbo.GHIN_Courses
     SET ExpiresAt = @expiresAt,
         UpdatedAt = GETUTCDATE()
     WHERE CourseId = @courseId`,
    {
      courseId: { type: sql.VarChar(50), value: String(courseId) },
      expiresAt: { type: sql.DateTime2, value: now }
    }
  );
  return { courseId: String(courseId), invalidatedAt: now.toISOString() };
}

async function courseHasCachedRatings(courseId) {
  const sql = database.sql;
  const id = readCourseId(courseId);
  const rows = await database.query(
    `SELECT TOP 1 1 AS hasRatings
     FROM dbo.GHIN_CourseTees
     WHERE CourseId = @courseId
       AND (
         CourseRating18 IS NOT NULL
         OR SlopeRating18 IS NOT NULL
         OR CourseRatingF9 IS NOT NULL
         OR SlopeRatingF9 IS NOT NULL
         OR CourseRatingB9 IS NOT NULL
         OR SlopeRatingB9 IS NOT NULL
       )`,
    { courseId: { type: sql.VarChar(50), value: id } }
  );
  return Boolean(rows && rows.length);
}

// A course rating stored in a DECIMAL(4,1) column comes back rounded to one decimal.
function toStoredCourseRating(value) {
  if (value === null || value === undefined) {
    return null;
  }
  return Math.round(Number(value) * 10) / 10;
}

function toStoredSlope(value) {
  if (value === null || value === undefined) {
    return null;
  }
  return Math.round(value);
}

/**
 * The rating values a ratings-only load writes for each tee, one row per distinct tee id,
 * exactly as dbo.GHIN_CourseTees stores them. `course` is usaGhinApiClient.getCourse's result:
 * getCourse returns null unless USGA sent a TeeSets array, and every normalized tee has a teeId.
 */
function ratingsOnlyTeeRows(course) {
  const rows = [];
  const seenTeeIds = new Set();
  for (const tee of course.tees) {
    const teeId = String(tee.teeId).trim();
    if (seenTeeIds.has(teeId)) continue;
    seenTeeIds.add(teeId);
    rows.push({
      teeId,
      courseRating18: toStoredCourseRating(tee.courseRating),
      slopeRating18: toStoredSlope(tee.slope),
      courseRatingF9: toStoredCourseRating(tee.courseRatingF9),
      slopeRatingF9: toStoredSlope(tee.slopeRatingF9),
      courseRatingB9: toStoredCourseRating(tee.courseRatingB9),
      slopeRatingB9: toStoredSlope(tee.slopeRatingB9)
    });
  }
  return rows;
}

/**
 * The cache snapshot as it reads after upsertCacheDbRatingsOnly: matching tees carry the new
 * ratings; tee and hole structure is unchanged by a ratings-only write.
 */
function applyRatingsOnlyToSnapshot(snapshot, course) {
  const ratingsByTeeId = new Map(ratingsOnlyTeeRows(course).map((row) => [row.teeId, row]));
  return {
    ...snapshot,
    tees: snapshot.tees.map((tee) => {
      const ratings = ratingsByTeeId.get(String(tee.teeId));
      if (!ratings) {
        return tee;
      }
      return {
        ...tee,
        courseRating18: ratings.courseRating18,
        slopeRating18: ratings.slopeRating18,
        courseRatingF9: ratings.courseRatingF9,
        slopeRatingF9: ratings.slopeRatingF9,
        courseRatingB9: ratings.courseRatingB9,
        slopeRatingB9: ratings.slopeRatingB9
      };
    })
  };
}

/**
 * Phase 2: write Course Rating / Slope only; leave public tee/hole structure untouched.
 */
async function upsertCacheDbRatingsOnly(course, options = {}) {
  await ensureCacheTables();
  const sql = database.sql;
  const id = readCourseId(course.courseId);

  const now = options.now instanceof Date ? options.now : new Date();
  const expiry = courseCachePolicy.computeCacheExpiresAt(now, options);
  const cacheSource = courseCachePolicy.resolveCacheSource(options.cacheSource, options);

  // One round trip: course expiry + every tee's ratings in a single batch, in one transaction.
  // (Previously one UPDATE per tee, run one after another: ~0.86 s for 10 tees on course 3857.)
  const params = {
    courseId: { type: sql.VarChar(50), value: id },
    cachedAt: { type: sql.DateTime2, value: now },
    expiresAt: { type: sql.DateTime2, value: expiry },
    cacheSource: { type: sql.NVarChar(50), value: cacheSource }
  };
  const valueRows = [];
  for (const teeRatings of ratingsOnlyTeeRows(course)) {
    const i = valueRows.length;
    params[`t${i}`] = { type: sql.VarChar(50), value: teeRatings.teeId };
    params[`cr${i}`] = { type: sql.Decimal(4, 1), value: teeRatings.courseRating18 };
    params[`sr${i}`] = { type: sql.Int, value: teeRatings.slopeRating18 };
    params[`crf${i}`] = { type: sql.Decimal(4, 1), value: teeRatings.courseRatingF9 };
    params[`srf${i}`] = { type: sql.Int, value: teeRatings.slopeRatingF9 };
    params[`crb${i}`] = { type: sql.Decimal(4, 1), value: teeRatings.courseRatingB9 };
    params[`srb${i}`] = { type: sql.Int, value: teeRatings.slopeRatingB9 };
    valueRows.push(`(@t${i}, @cr${i}, @sr${i}, @crf${i}, @srf${i}, @crb${i}, @srb${i})`);
  }

  const teeUpdateSql = valueRows.length
    ? `UPDATE t
       SET CourseRating18 = v.CourseRating18,
           SlopeRating18 = v.SlopeRating18,
           CourseRatingF9 = v.CourseRatingF9,
           SlopeRatingF9 = v.SlopeRatingF9,
           CourseRatingB9 = v.CourseRatingB9,
           SlopeRatingB9 = v.SlopeRatingB9,
           UpdatedAt = GETUTCDATE()
       FROM dbo.GHIN_CourseTees t
       INNER JOIN (VALUES ${valueRows.join(',\n         ')})
         AS v (TeeId, CourseRating18, SlopeRating18, CourseRatingF9, SlopeRatingF9, CourseRatingB9, SlopeRatingB9)
         ON t.TeeId = v.TeeId
       WHERE t.CourseId = @courseId;
       SET @updatedTees = @@ROWCOUNT;`
    : '';

  const rows = await database.query(
    `SET XACT_ABORT ON;
     DECLARE @updatedTees INT = 0;
     BEGIN TRANSACTION;
     UPDATE dbo.GHIN_Courses
     SET CachedAt = @cachedAt,
         ExpiresAt = @expiresAt,
         CacheSource = @cacheSource,
         UpdatedAt = GETUTCDATE()
     WHERE CourseId = @courseId;
     ${teeUpdateSql}
     COMMIT TRANSACTION;
     SELECT @updatedTees AS updatedCount;`,
    params
  );
  const updatedTees = Number(rows?.[0]?.updatedCount || 0);

  return { courseId: id, updatedTees, expiresAt: expiry, cacheSource };
}

async function mirrorRatingsOnlyToGolfDb(course) {
  const callbackUrl = requireMirrorCallbackUrl();
  const callbackApiKey = process.env.GHIN_MIDDLEWARE_API_KEY;
  const id = readCourseId(course.courseId);

  if (!callbackApiKey) {
    throw new Error('GHIN_MIDDLEWARE_API_KEY is required to mirror ratings-only.');
  }

  const tees = (course.tees || []).map((tee) => ({
    ghinTeeId: String(tee.teeId),
    courseRating18: tee.courseRating ?? null,
    slopeRating18: tee.slope != null ? Math.round(tee.slope) : null,
    courseRatingF9: tee.courseRatingF9 ?? null,
    slopeRatingF9: tee.slopeRatingF9 != null ? Math.round(tee.slopeRatingF9) : null,
    courseRatingB9: tee.courseRatingB9 ?? null,
    slopeRatingB9: tee.slopeRatingB9 != null ? Math.round(tee.slopeRatingB9) : null
  }));

  const response = await runWithMirrorCallbackSlot(async () => fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': callbackApiKey
    },
    body: JSON.stringify({
      ratingsOnly: true,
      ghinCourseId: id,
      tees
    })
  }));

  return readCallbackReply(response, 'Ratings-only mirror callback');
}

/**
 * Coalesced on-demand fetch: fresh ratings hit, else one USGA getCourse shared by concurrent callers.
 * Day-ttl with existing public catalog: persist CR/Slope only (Phase 2).
 * Missing public catalog or webhook/fullSync: full processCourseSync.
 * Legacy mode: still returns cache if present (even if ExpiresAt far future).
 */
const COURSE_LOAD_LOG_MS = Number(process.env.COURSE_LOAD_LOG_MS || 1000);

// Times each step of a course load and reports one line per load: which path it took
// (cache, USGA ratings-only, USGA full, joined another caller's fetch) and where the time went.
async function getOrFetchCourse(courseId, options = {}) {
  const started = Date.now();
  const timing = { steps: {}, path: 'unknown' };
  timing.step = async (name, fn) => {
    const s = Date.now();
    try {
      return await fn();
    } finally {
      timing.steps[name] = (timing.steps[name] || 0) + (Date.now() - s);
    }
  };
  let result;
  let error;
  try {
    result = await getOrFetchCourseTimed(courseId, options, timing);
    return result;
  } catch (err) {
    error = err;
    throw err;
  } finally {
    const totalMs = Date.now() - started;
    const path = timing.path === 'unknown' && result?.source ? result.source : timing.path;
    const details = {
      courseId,
      path,
      source: result?.source,
      totalMs,
      steps: timing.steps,
      forceRefresh: Boolean(options.forceRefresh),
      fullSync: Boolean(options.fullSync),
      fromWebhook: Boolean(options.fromWebhook),
      error: error?.message
    };
    trackDependency('course-load', `course.load ${path}`, totalMs, !error, error ? 1 : 0, {
      type: 'InProc',
      data: `courseId=${details.courseId}`,
      properties: Object.fromEntries(Object.entries({
        courseId: details.courseId, path, source: details.source,
        steps: JSON.stringify(timing.steps), error: details.error
      }).filter(([, v]) => v !== undefined))
    });
    if (error) {
      logger.error('Course load failed', details);
    } else if (totalMs >= COURSE_LOAD_LOG_MS) {
      logger.warn('Slow course load', details);
    } else {
      logger.debug('Course load', details);
    }
  }
}

async function getOrFetchCourseTimed(courseId, options, timing) {
  const id = readCourseId(courseId);

  await timing.step('ensureCacheTables', () => ensureCacheTables());

  const forceRefresh = Boolean(options.forceRefresh);
  const fromWebhook = Boolean(options.fromWebhook);
  const fullSync = Boolean(options.fullSync) || fromWebhook;
  const syncMirror = options.syncMirror !== false;

  const snapshot = await timing.step('cacheSnapshot', () => readCourseCacheSnapshot(id));
  const hasPublic = snapshot.exists;
  const cacheFresh = hasPublic && courseCachePolicy.isCacheFresh(snapshot.courseRow);
  const hasRatings = snapshot.tees.some(cachedTeeRowHasRatings);
  // Every cached tee must carry today's ratings to serve the cache. A course left partly rated (Dogwood
  // 37054 on 11/29/26: 2 of 14 tees rated by the ratings-only path before 2e1ea2b) goes back to USGA,
  // so players see every tee instead of the rated few until the midnight expiry.
  const everyTeeRated = snapshot.tees.length > 0 && snapshot.tees.every(cachedTeeRowHasRatings);
  const ratingsFresh = cacheFresh && everyTeeRated;
  const snapshotFreshness = {
    fresh: cacheFresh,
    expiresAt: hasPublic ? snapshot.courseRow.expiresAt : null
  };
  const isManualCacheSource = hasPublic
    && String(snapshot.courseRow.cacheSource).trim().toUpperCase() === 'MANUAL';
  const isManualCourse = String(id).toUpperCase().startsWith('MANUAL-') || isManualCacheSource;

  // Manual/non-USGA courses cannot be re-fetched from GHIN; serve cache only.
  if (isManualCourse) {
    timing.path = 'manual_cache';
    const cached = mirrorPayloadFromCacheSnapshot(snapshot);
    if (cached) {
      return {
        course: cached,
        source: 'cache',
        ratingsFresh: hasRatings,
        ratingsOnly: false,
        cacheMode: courseCachePolicy.getCourseCacheMode(),
        cacheFreshness: snapshotFreshness,
        manual: true
      };
    }
    return {
      course: null,
      source: 'cache',
      notFound: true,
      cacheMode: courseCachePolicy.getCourseCacheMode(),
      manual: true
    };
  }

  if (!forceRefresh && ratingsFresh) {
    timing.path = 'cache';
    return {
      course: mirrorPayloadFromCacheSnapshot(snapshot),
      source: 'cache',
      ratingsFresh: true,
      ratingsOnly: false,
      cacheMode: courseCachePolicy.getCourseCacheMode(),
      cacheFreshness: snapshotFreshness
    };
  } else if (forceRefresh && courseCachePolicy.isDayTtlMode() && fullSync) {
    await timing.step('invalidate', () => markCourseCacheInvalidated(id));
  }

  if (courseFetchInFlight.has(id)) {
    timing.path = 'joined_inflight_fetch';
    return timing.step('waitInflightFetch', () => courseFetchInFlight.get(id));
  }

  const promise = (async () => {
    timing.path = 'usga';
    const course = await timing.step('usgaGetCourse', () => usaGhinApiClient.getCourse(id));
    if (!course) {
      return {
        course: null,
        source: 'usga',
        notFound: true,
        cacheMode: courseCachePolicy.getCourseCacheMode()
      };
    }

    const syncOptions = {
      detectNoop: options.detectNoop !== false,
      syncMirror,
      cacheSource: options.cacheSource,
      fromWebhook,
      fromRecon: Boolean(options.fromRecon)
    };

    // Ratings-only updates tees by USGA tee id and never adds one. When USGA re-issues tee ids
    // (Lakewood Golf Club - Dogwood 37054, 11/29/26: 12 of 14 tees), only a full sync writes the
    // new tees; ratings-only would leave them unrated and the app drops unrated tees.
    const cachedTeeIds = new Set(snapshot.tees.map((tee) => String(tee.teeId)));
    const usgaTeeIdsAllCached = course.tees.every((tee) => cachedTeeIds.has(String(tee.teeId)));
    const useRatingsOnly = courseCachePolicy.isDayTtlMode()
      && hasPublic
      && !fullSync
      && usgaTeeIdsAllCached;

    if (useRatingsOnly) {
      timing.path = 'usga_ratings_only';
      // The cache write and the golfdb mirror callback both work from the USGA payload, so they run
      // together. The returned course is the snapshot read above with the new ratings applied, which
      // is what a re-read would return: a ratings-only write leaves tee and hole structure alone.
      // Either failure still fails the load, as before.
      const [ratingsWrite] = await Promise.all([
        timing.step('upsertRatingsOnly', () => upsertCacheDbRatingsOnly(course, syncOptions)),
        syncMirror ? timing.step('mirrorRatingsOnly', () => mirrorRatingsOnlyToGolfDb(course)) : null
      ]);
      return {
        course: mirrorPayloadFromCacheSnapshot(applyRatingsOnlyToSnapshot(snapshot, course)),
        source: options.fromWebhook ? 'webhook_refetch' : 'usga_ratings',
        ratingsFresh: true,
        ratingsOnly: true,
        cacheMode: courseCachePolicy.getCourseCacheMode(),
        cacheFreshness: {
          fresh: courseCachePolicy.isCacheFresh({ expiresAt: ratingsWrite.expiresAt }),
          expiresAt: ratingsWrite.expiresAt
        }
      };
    }

    timing.path = 'usga_full_sync';
    await timing.step('processCourseSync', () => processCourseSync(course, syncOptions));
    // Every working-set path sends the cache mirror shape (ghinCourseId, ghinTeeId, courseRating18...),
    // so the full sync re-reads what it just wrote instead of sending the raw USGA course.
    const synced = await timing.step('syncedSnapshot', () => readCourseCacheSnapshot(id));
    if (!synced.exists) {
      throw new Error(`Course ${id} is missing from the cache after its full sync`);
    }
    const syncedFreshness = await timing.step('freshness', () => getCachedCourseFreshness(id));
    return {
      course: mirrorPayloadFromCacheSnapshot(synced),
      source: fromWebhook ? 'webhook_refetch' : 'usga_fetch',
      ratingsFresh: true,
      ratingsOnly: false,
      cacheMode: courseCachePolicy.getCourseCacheMode(),
      cacheFreshness: {
        fresh: syncedFreshness.fresh,
        expiresAt: syncedFreshness.exists ? syncedFreshness.row.expiresAt : null
      }
    };
  })().finally(() => {
    courseFetchInFlight.delete(id);
  });

  courseFetchInFlight.set(id, promise);
  return promise;
}

async function nullCacheDbTeeRatings(courseId) {
  const sql = database.sql;
  const id = readCourseId(courseId);

  return runWithCacheWriteRetry(id, async () => {
    const rows = await database.query(
      `UPDATE dbo.GHIN_CourseTees
       SET CourseRating18 = NULL,
           SlopeRating18 = NULL,
           CourseRatingF9 = NULL,
           SlopeRatingF9 = NULL,
           CourseRatingB9 = NULL,
           SlopeRatingB9 = NULL,
           UpdatedAt = GETUTCDATE()
       WHERE CourseId = @courseId
         AND (
           CourseRating18 IS NOT NULL
           OR SlopeRating18 IS NOT NULL
           OR CourseRatingF9 IS NOT NULL
           OR SlopeRatingF9 IS NOT NULL
           OR CourseRatingB9 IS NOT NULL
           OR SlopeRatingB9 IS NOT NULL
         );
       SELECT @@ROWCOUNT AS nulledCount;`,
      { courseId: { type: sql.VarChar(50), value: id } }
    );

    const nulledTees = Number(
      rows?.[rows.length - 1]?.nulledCount
      || rows?.[0]?.nulledCount
      || 0
    );
    return { courseId: id, nulledTees };
  });
}

async function mirrorNullRatingsToGolfDb(courseId) {
  const callbackUrl = process.env.GHIN_IMPORT_CALLBACK_URL;
  const callbackApiKey = process.env.GHIN_MIDDLEWARE_API_KEY;
  const id = readCourseId(courseId);

  if (!callbackUrl) {
    throw new Error('GHIN_IMPORT_CALLBACK_URL is required to null GolfDB runtime ratings.');
  }
  if (!callbackApiKey) {
    throw new Error('GHIN_MIDDLEWARE_API_KEY is required to null GolfDB runtime ratings.');
  }

  const response = await runWithMirrorCallbackSlot(async () => fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': callbackApiKey
    },
    body: JSON.stringify({
      nullRatings: true,
      ghinCourseId: id
    })
  }));

  return readCallbackReply(response, 'Null-ratings mirror callback');
}

async function mirrorRetireCourseToGolfDb(courseId) {
  const callbackUrl = process.env.GHIN_IMPORT_CALLBACK_URL;
  const callbackApiKey = process.env.GHIN_MIDDLEWARE_API_KEY;
  const id = readCourseId(courseId);

  if (!callbackUrl) {
    throw new Error('GHIN_IMPORT_CALLBACK_URL is required to retire a GolfDB runtime course.');
  }
  if (!callbackApiKey) {
    throw new Error('GHIN_MIDDLEWARE_API_KEY is required to retire a GolfDB runtime course.');
  }

  const response = await runWithMirrorCallbackSlot(async () => fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': callbackApiKey
    },
    body: JSON.stringify({
      retireCourse: true,
      ghinCourseId: id
    })
  }));

  return readCallbackReply(response, 'Retire-course mirror callback');
}

/**
 * Marks a course retired after USGA rejects its course_id as invalid:
 * expires the CacheDB row, clears cached ratings, and mirrors retirement to GolfDB.
 */
async function retireCourse(courseId, options = {}) {
  const id = readCourseId(courseId);
  const syncMirror = options.syncMirror !== false;

  await markCourseCacheInvalidated(id);
  const cacheNull = await nullCacheDbTeeRatings(id);
  const mirror = syncMirror ? await mirrorRetireCourseToGolfDb(id) : null;

  return {
    courseId: id,
    cacheNulledTees: cacheNull.nulledTees,
    mirror
  };
}

// USGA course ids players are headed to or just played (drafts, recent and future games,
// current events, open or claimed trip packs), from the app's callback; for the nightly tee id check.
async function listUpcomingPlayGolfDbCourseIds() {
  const callbackUrl = process.env.GHIN_IMPORT_CALLBACK_URL;
  const callbackApiKey = process.env.GHIN_MIDDLEWARE_API_KEY;
  if (!callbackUrl) {
    throw new Error('GHIN_IMPORT_CALLBACK_URL is required to list upcoming-play courses.');
  }
  if (!callbackApiKey) {
    throw new Error('GHIN_MIDDLEWARE_API_KEY is required to list upcoming-play courses.');
  }

  const response = await runWithMirrorCallbackSlot(async () => fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': callbackApiKey
    },
    body: JSON.stringify({ mode: 'list-upcoming-play-course-ids' })
  }));

  const reply = await readCallbackReply(response, 'List-upcoming-play GolfDB callback');
  if (!Array.isArray(reply.courseIds)) {
    throw new Error('List-upcoming-play GolfDB callback reply has no courseIds array');
  }
  return reply.courseIds.map(readCourseId);
}

async function listRatedGolfDbCourseIds(options = {}) {
  const callbackUrl = process.env.GHIN_IMPORT_CALLBACK_URL;
  const callbackApiKey = process.env.GHIN_MIDDLEWARE_API_KEY;
  const limitRaw = Number(options.limit);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(2000, Math.floor(limitRaw))) : 500;

  if (!callbackUrl) {
    throw new Error('GHIN_IMPORT_CALLBACK_URL is required to list GolfDB rated courses.');
  }
  if (!callbackApiKey) {
    throw new Error('GHIN_MIDDLEWARE_API_KEY is required to list GolfDB rated courses.');
  }

  const response = await runWithMirrorCallbackSlot(async () => fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': callbackApiKey
    },
    body: JSON.stringify({
      listRatedCourseIds: true,
      mode: 'list-rated-course-ids',
      limit
    })
  }));

  const reply = await readCallbackReply(response, 'List-rated GolfDB callback');
  if (!Array.isArray(reply.courseIds)) {
    throw new Error('List-rated GolfDB callback reply has no courseIds array');
  }
  const courseIds = reply.courseIds.map(readCourseId);

  return {
    courseIds,
    count: courseIds.length
  };
}

/**
 * Null GolfDB ratings when CacheDB says the day-cache is expired / ratings already gone.
 * Closes the hole where CacheDB NULL succeeded but mirror failed (next purge skips).
 */
async function reconcileOrphanGolfDbRatings(options = {}) {
  if (!courseCachePolicy.isDayTtlMode()) {
    return {
      skipped: true,
      reason: 'not_day_ttl',
      checked: 0,
      orphanCandidates: 0,
      nulledCourses: 0,
      mirrorFailures: [],
      sampleCourseIds: []
    };
  }

  await ensureCacheTables();
  const now = options.now instanceof Date ? options.now : new Date();
  const limitRaw = Number(options.limit);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(2000, Math.floor(limitRaw))) : 500;

  const listed = await listRatedGolfDbCourseIds({ limit });
  const { courseIds } = listed;
  let orphanCandidates = 0;
  let nulledCourses = 0;
  const mirrorFailures = [];
  const sampleCourseIds = [];

  for (const courseId of courseIds) {
    const freshness = await getCachedCourseFreshness(courseId);
    const cacheSource = String(freshness.row?.cacheSource || '').trim().toUpperCase();
    if (cacheSource === 'MANUAL' || String(courseId).toUpperCase().startsWith('MANUAL-')) {
      continue;
    }
    const hasRatings = freshness.exists ? await courseHasCachedRatings(courseId) : false;
    const expiresAt = freshness.row?.expiresAt ? new Date(freshness.row.expiresAt) : null;
    const cacheExpired = !freshness.exists || !expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime();
    const isOrphan = cacheExpired || !hasRatings;

    if (!isOrphan) {
      continue;
    }

    orphanCandidates += 1;
    if (sampleCourseIds.length < 20) {
      sampleCourseIds.push(courseId);
    }

    try {
      await mirrorNullRatingsToGolfDb(courseId);
      nulledCourses += 1;
    } catch (err) {
      mirrorFailures.push({
        courseId,
        error: err && err.message ? err.message : String(err)
      });
      logger.warn('Orphan GolfDB ratings null failed', {
        courseId,
        error: err && err.message ? err.message : String(err)
      });
    }
  }

  logger.info('Orphan GolfDB ratings reconcile completed', {
    checked: courseIds.length,
    orphanCandidates,
    nulledCourses,
    mirrorFailureCount: mirrorFailures.length,
    sampleCourseIds: sampleCourseIds.slice(0, 10)
  });

  return {
    skipped: false,
    checked: courseIds.length,
    orphanCandidates,
    nulledCourses,
    mirrorFailures,
    sampleCourseIds
  };
}

/**
 * Phase 1: day-TTL expiry NULLs Course Rating / Slope in CacheDB + GolfDB.
 * Never DELETE public catalog rows (courses/tees/holes).
 */
async function purgeExpiredCacheCourses(options = {}) {
  if (!courseCachePolicy.isDayTtlMode()) {
    return {
      skipped: true,
      reason: 'not_day_ttl',
      cacheMode: courseCachePolicy.getCourseCacheMode(),
      nulledCourses: 0,
      nulledTees: 0,
      mirrorFailures: [],
      courseIds: [],
      deletedCourses: 0,
      deletedTees: 0,
      deletedHoles: 0
    };
  }

  await ensureCacheTables();
  const sql = database.sql;
  const now = options.now instanceof Date ? options.now : new Date();
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : 500;
  const mirror = options.mirror !== false;

  const expired = await runWithCacheWriteRetry('purge-expired-select', async () => database.query(
    `SELECT TOP (@limit) c.CourseId AS courseId
     FROM dbo.GHIN_Courses c
     WHERE c.ExpiresAt <= @now
       AND UPPER(LTRIM(RTRIM(ISNULL(c.CacheSource, '')))) <> 'MANUAL'
       AND EXISTS (
         SELECT 1
         FROM dbo.GHIN_CourseTees t
         WHERE t.CourseId = c.CourseId
           AND (
             t.CourseRating18 IS NOT NULL
             OR t.SlopeRating18 IS NOT NULL
             OR t.CourseRatingF9 IS NOT NULL
             OR t.SlopeRatingF9 IS NOT NULL
             OR t.CourseRatingB9 IS NOT NULL
             OR t.SlopeRatingB9 IS NOT NULL
           )
       )
     ORDER BY c.ExpiresAt ASC`,
    {
      limit: { type: sql.Int, value: limit },
      now: { type: sql.DateTime2, value: now }
    }
  ));

  // GHIN_Courses.CourseId is the key column.
  const courseIds = expired.map((row) => readCourseId(row.courseId));
  if (courseIds.length === 0) {
    return {
      skipped: false,
      nulledCourses: 0,
      nulledTees: 0,
      mirrorFailures: [],
      courseIds: [],
      deletedCourses: 0,
      deletedTees: 0,
      deletedHoles: 0
    };
  }

  let nulledCourses = 0;
  let nulledTees = 0;
  const mirrorFailures = [];

  for (const courseId of courseIds) {
    const cacheResult = await nullCacheDbTeeRatings(courseId);
    // Skip already-null courses (selection should have excluded them; belt-and-suspenders).
    if (!cacheResult.nulledTees) {
      continue;
    }
    nulledCourses += 1;
    nulledTees += cacheResult.nulledTees;

    if (mirror) {
      try {
        await mirrorNullRatingsToGolfDb(courseId);
      } catch (err) {
        mirrorFailures.push({
          courseId,
          error: err && err.message ? err.message : String(err)
        });
        logger.warn('Failed to null GolfDB runtime ratings after CacheDB ratings expiry', {
          courseId,
          error: err && err.message ? err.message : String(err)
        });
      }
    }
  }

  logger.info('Expired CacheDB/GolfDB course ratings NULLed (public catalog retained)', {
    nulledCourses,
    nulledTees,
    mirrorFailureCount: mirrorFailures.length,
    sampleCourseIds: courseIds.slice(0, 10)
  });

  return {
    skipped: false,
    nulledCourses,
    nulledTees,
    mirrorFailures,
    courseIds,
    deletedCourses: 0,
    deletedTees: 0,
    deletedHoles: 0
  };
}

module.exports = {
  getCachedCourseFreshness,
  getOrFetchCourse,
  courseHasCachedRatings,
  upsertCacheDbRatingsOnly,
  mirrorRatingsOnlyToGolfDb,
  purgeExpiredCacheCourses,
  nullCacheDbTeeRatings,
  mirrorNullRatingsToGolfDb,
  mirrorRetireCourseToGolfDb,
  retireCourse,
  listRatedGolfDbCourseIds,
  listUpcomingPlayGolfDbCourseIds,
  readCourseCacheSnapshot,
  reconcileOrphanGolfDbRatings,
  markCourseCacheInvalidated,
  buildCacheUpsertPayload,
  buildMirrorPayload,
  buildMirrorPayloadFromCache,
  bulkUpsertCoursesToCache,
  hashPayload,
  getReconciliationCandidateCourseIds,
  reconcileAllCandidates,
  processCourseSync,
  reconcileCourses,
  upsertCourseToCache,
  upsertCourseHeaderToCache,
  syncMirrorForCourse,
  COURSE_VALIDATION_FAILED_CODE,
  validateCourseForSync
};
