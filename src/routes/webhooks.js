const crypto = require('crypto');
const express = require('express');
const { body, query, validationResult } = require('express-validator');
const { createLogger } = require('../utils/logger');
const { sendErrorReply, readCaughtErrorReply, sendCaughtErrorReply } = require('../utils/errorReplies');
const usaGhinApiClient = require('../services/usaGhinApiClient');
const { reconcileCourses, reconcileAllCandidates, getOrFetchCourse, markCourseCacheInvalidated, purgeExpiredCacheCourses, retireCourse, COURSE_VALIDATION_FAILED_CODE } = require('../services/courseSyncService');
const { isUsgaCourseRetiredError } = require('../services/usaGhinApiClient');
const { ensureCourseWebhook, getCourseWebhookStatus, ensureGpaWebhook, getGpaWebhookStatus } = require('../services/ghinWebhookService');
const { emitGrokBotEvent } = require('../services/grokBotEventWebhook');
const { loadSecrets } = require('../config/secrets');
const { getMetricsSnapshot } = require('../services/syncMetricsService');
const { getDurableMetricsSnapshot } = require('../services/reconciliationHistoryService');

const router = express.Router();
const logger = createLogger('webhooks');

async function ensureRuntimeSecretsLoaded() {
  const secrets = await loadSecrets();
  Object.assign(process.env, secrets);
}

function createTraceId(prefix = 'webhook') {
  if (typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }

  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function getWebhookScalar(payload, keys) {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  for (const key of keys) {
    const value = payload[key];
    if (value !== null && value !== undefined && String(value).trim() !== '') {
      return String(value).trim();
    }
  }

  return null;
}


const COURSE_ID_KEYS = ['CourseID', 'CourseId', 'course_id', 'courseId'];

function getCourseIdFromPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const candidates = [
    payload,
    payload.object,
    payload.object?.course,
    payload.object?.Course,
    payload.course,
    payload.data
  ];

  for (const candidate of candidates) {
    const found = getWebhookScalar(candidate, COURSE_ID_KEYS);
    if (found) {
      return found;
    }
  }

  const objectType = getWebhookScalar(payload, ['object_type', 'objectType']);
  if (objectType && objectType.toLowerCase() === 'course') {
    const objectId = getWebhookScalar(payload.object, ['id', 'ID']);
    if (objectId) {
      return objectId;
    }
  }

  return null;
}

function assertWebhookToken(req, tokenEnvKey) {
  const expected = process.env[tokenEnvKey];
  if (!expected) {
    throw Object.assign(new Error(`${tokenEnvKey} is not configured.`), {
      status: 500,
      code: 'WEBHOOK_AUTH_NOT_CONFIGURED'
    });
  }

  const token = req.query.token;
  if (!token || token !== expected) {
    throw Object.assign(new Error('Invalid webhook token.'), {
      status: 401,
      code: 'INVALID_WEBHOOK_TOKEN'
    });
  }
}

async function forwardWebhookPayload(callbackUrlEnvKey, payload, forwardHeaders = {}, traceContext = {}) {
  const callbackUrl = process.env[callbackUrlEnvKey];
  const callbackApiKey = process.env.GHIN_MIDDLEWARE_API_KEY;

  if (!callbackUrl) {
    throw Object.assign(new Error(`${callbackUrlEnvKey} is not configured.`), {
      status: 500,
      code: 'WEBHOOK_FORWARD_NOT_CONFIGURED'
    });
  }

  if (!callbackApiKey) {
    throw Object.assign(new Error('GHIN_MIDDLEWARE_API_KEY is not configured.'), {
      status: 500,
      code: 'WEBHOOK_FORWARD_AUTH_NOT_CONFIGURED'
    });
  }

  logger.info('Forwarding webhook payload', {
    traceId: traceContext.traceId || null,
    callbackUrlEnvKey,
    callbackUrl,
    payloadKeys: Object.keys(payload || {}),
    webhookId: traceContext.webhookId || null,
    webhookSentAt: traceContext.webhookSentAt || null,
    objectType: traceContext.objectType || null,
    action: traceContext.action || null
  });

  const response = await fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': callbackApiKey,
      ...forwardHeaders
    },
    body: JSON.stringify(payload || {})
  });

  const bodyText = await response.text();

  if (!response.ok) {
    logger.error('Webhook forward failed', {
      traceId: traceContext.traceId || null,
      callbackUrl,
      status: response.status,
      webhookId: traceContext.webhookId || null,
      responseBody: bodyText
    });
    throw Object.assign(new Error(`Webhook forward failed (${response.status}): ${bodyText}`), {
      status: 502,
      code: 'WEBHOOK_FORWARD_FAILED'
    });
  }

  // The API callback always answers with JSON; an empty or unparseable success body is a failed forward.
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch (parseError) {
    throw Object.assign(new Error(`Webhook forward returned a body that is not JSON (${response.status}): ${parseError.message}`), {
      status: 502,
      code: 'WEBHOOK_FORWARD_FAILED'
    });
  }

  logger.info('Webhook forward completed', {
    traceId: traceContext.traceId || null,
    callbackUrl,
    status: response.status,
    webhookId: traceContext.webhookId || null,
    callbackMode: parsed?.mode || null,
    callbackUpdatedUsers: parsed?.updatedUsers ?? null
  });

  return parsed;
}

const inFlightCourseWebhookSyncs = new Map();

async function runCourseWebhookSyncOnce({ courseId, objectType, action, webhookId, reqMeta }) {
  try {
    // Invalidate first so a failed refetch cannot leave a falsely-fresh ExpiresAt.
    try {
      await markCourseCacheInvalidated(courseId);
    } catch (invalidateError) {
      logger.warn('Course webhook invalidate skipped (course may be uncached)', {
        courseId,
        error: invalidateError.message
      });
    }

    const fetchResult = await getOrFetchCourse(courseId, {
      forceRefresh: true,
      fromWebhook: true,
      cacheSource: 'webhook_refetch'
    });

    if (fetchResult.notFound || !fetchResult.course) {
      logger.warn('GHIN webhook referenced unknown course id', {
        courseId,
        objectType,
        action,
        webhookId
      });
      return;
    }

    logger.info('Completed GHIN course webhook sync', {
      courseId,
      objectType,
      action,
      webhookId,
      source: fetchResult.source,
      cacheMode: fetchResult.cacheMode
    });
  } catch (error) {
    if (error && error.code === COURSE_VALIDATION_FAILED_CODE) {
      logger.warn('Ignored GHIN course webhook with invalid upstream course data', {
        courseId,
        objectType,
        action,
        webhookId,
        failureBucket: error.failureBucket,
        error: error.message
      });
      return;
    }

    if (isUsgaCourseRetiredError(error)) {
      try {
        const retired = await retireCourse(courseId);
        logger.info('Retired USGA course after webhook rejected course_id as invalid', {
          courseId,
          objectType,
          action,
          webhookId,
          cacheNulledTees: retired.cacheNulledTees,
          mirrorStatus: retired.mirror ? retired.mirror.status : null
        });
        return;
      } catch (retireError) {
        logger.error('Failed to retire USGA course after invalid course_id webhook', {
          courseId,
          objectType,
          action,
          webhookId,
          error: retireError.message
        });
        await emitGrokBotEvent({
          type: 'course.webhook.failed',
          meta: {
            courseId,
            status: 'failed',
            httpStatus: 500,
            code: 'COURSE_RETIRE_FAILED',
            error: retireError.message,
            ...reqMeta
          }
        });
        return;
      }
    }

    const reply = readCaughtErrorReply(error, {
      status: 500,
      code: 'WEBHOOK_PROCESSING_ERROR',
      message: 'Course webhook processing failed'
    });
    logger.error('Course webhook processing failed', {
      courseId,
      objectType,
      action,
      webhookId,
      status: reply.status,
      code: reply.error.code,
      error: error.message
    });

    await emitGrokBotEvent({
      type: 'course.webhook.failed',
      meta: {
        courseId,
        status: 'failed',
        httpStatus: reply.status,
        code: reply.error.code,
        error: error.message,
        ...reqMeta
      }
    });
  }
}

function scheduleCourseWebhookSync({ courseId, objectType, action, webhookId, req }) {
  const existing = inFlightCourseWebhookSyncs.get(courseId);
  if (existing) {
    existing.rerunRequested = true;
    existing.latestMeta = { objectType, action, webhookId };
    return { deduplicated: true };
  }

  const reqMeta = {
    ip: req.ip,
    userAgent: typeof req.get('user-agent') === 'string' ? req.get('user-agent') : null,
    payloadKeys: Object.keys(req.body)
  };

  const entry = {
    rerunRequested: false,
    latestMeta: { objectType, action, webhookId },
    promise: null
  };

  entry.promise = (async () => {
    try {
      let nextMeta = entry.latestMeta;
      while (nextMeta) {
        entry.rerunRequested = false;
        await runCourseWebhookSyncOnce({
          courseId,
          objectType: nextMeta.objectType,
          action: nextMeta.action,
          webhookId: nextMeta.webhookId,
          reqMeta
        });
        nextMeta = entry.rerunRequested ? entry.latestMeta : null;
      }
    } finally {
      inFlightCourseWebhookSyncs.delete(courseId);
    }
  })();

  inFlightCourseWebhookSyncs.set(courseId, entry);
  return { deduplicated: false };
}

async function flushCourseWebhookSyncs() {
  while (inFlightCourseWebhookSyncs.size > 0) {
    const pending = Array.from(inFlightCourseWebhookSyncs.values()).map((entry) => entry.promise);
    await Promise.allSettled(pending);
  }
}

router.post(
  '/ghin/course',
  [query('token').isString().trim().notEmpty()],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return sendErrorReply(res, 400, {
        code: 'INVALID_REQUEST',
        message: 'Missing or invalid webhook token parameter.',
        details: errors.array()
      });
    }

    try {
      await ensureRuntimeSecretsLoaded();
      assertWebhookToken(req, 'GHIN_COURSE_WEBHOOK_TOKEN');

      const objectType = getWebhookScalar(req.body, ['object_type', 'objectType']);
      const action = getWebhookScalar(req.body, ['action', 'event', 'eventType']);
      const webhookId = getWebhookScalar(req.body, ['webhook_id', 'webhookId']);
      const courseId = getCourseIdFromPayload(req.body);
      if (!courseId) {
        const hasBody = Boolean(req.body && typeof req.body === 'object');
        const hasObject = Boolean(hasBody && req.body.object && typeof req.body.object === 'object');
        const payloadKeys = hasBody ? Object.keys(req.body) : [];
        const objectKeys = hasObject ? Object.keys(req.body.object) : [];
        logger.warn('Ignored GHIN course webhook without course id', {
          payloadKeys,
          objectType,
          action,
          webhookId,
          objectKeys
        });
        return res.status(202).json({ status: 'ignored', reason: 'missing_course_id' });
      }

      const { deduplicated } = scheduleCourseWebhookSync({
        courseId,
        objectType,
        action,
        webhookId,
        req
      });

      logger.info('Accepted GHIN course webhook', {
        courseId,
        objectType,
        action,
        webhookId,
        deduplicated
      });

      return res.status(202).json({
        status: 'accepted',
        courseId,
        queued: true,
        deduplicated
      });
    } catch (error) {
      const reply = readCaughtErrorReply(error, {
        status: 500,
        code: 'WEBHOOK_PROCESSING_ERROR',
        message: 'Course webhook processing failed'
      });
      logger.error('Course webhook request rejected', {
        status: reply.status,
        code: reply.error.code,
        error: error.message
      });
      return sendErrorReply(res, reply.status, reply.error);
    }
  }
);

router.post(
  '/ghin/gpa',
  [query('token').isString().trim().notEmpty()],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return sendErrorReply(res, 400, {
        code: 'INVALID_REQUEST',
        message: 'Missing or invalid webhook token parameter.',
        details: errors.array()
      });
    }

    try {
      await ensureRuntimeSecretsLoaded();
      assertWebhookToken(req, 'GHIN_GPA_WEBHOOK_TOKEN');

      const traceId = String(req.get('x-webhook-trace-id') || '').trim() || createTraceId('gpa');
      const webhookId = getWebhookScalar(req.body, ['webhook_id', 'webhookId']);
      const webhookSentAt = getWebhookScalar(req.body, ['webhook_sent_at', 'webhookSentAt']);
      const objectType = getWebhookScalar(req.body, ['object_type', 'objectType']);
      const action = getWebhookScalar(req.body, ['action', 'event', 'eventType']);

      logger.info('Received GPA webhook', {
        traceId,
        contentType: req.get('content-type') || null,
        payloadKeys: Object.keys(req.body || {}),
        webhookId,
        webhookSentAt,
        objectType,
        action,
        originalUrl: req.originalUrl
      });

      const callbackResult = await forwardWebhookPayload(
        'GHIN_GPA_CALLBACK_URL',
        req.body || {},
        {
          'x-webhook-trace-id': traceId,
          ...(webhookId ? { 'x-ghin-webhook-id': webhookId } : {})
        },
        {
          traceId,
          webhookId,
          webhookSentAt,
          objectType,
          action
        }
      );

      return res.status(202).json({
        status: 'accepted',
        traceId,
        forwarded: true,
        callbackResult
      });
    } catch (error) {
      const reply = readCaughtErrorReply(error, {
        status: 500,
        code: 'WEBHOOK_PROCESSING_ERROR',
        message: 'GPA webhook processing failed'
      });
      logger.error('GPA webhook processing failed', {
        status: reply.status,
        code: reply.error.code,
        error: error.message
      });

      return sendErrorReply(res, reply.status, reply.error);
    }
  }
);

router.get('/ghin/course/status', async (_req, res) => {
  try {
    await ensureRuntimeSecretsLoaded();
    const status = await getCourseWebhookStatus();
    res.json(status);
  } catch (error) {
    logger.error('Failed to fetch course webhook status', { error: error.message });
    sendErrorReply(res, 502, {
      code: 'WEBHOOK_STATUS_FAILED',
      message: error.message
    });
  }
});

router.get('/ghin/gpa/status', async (_req, res) => {
  try {
    await ensureRuntimeSecretsLoaded();
    const status = await getGpaWebhookStatus();
    res.json(status);
  } catch (error) {
    logger.error('Failed to fetch GPA webhook status', { error: error.message });
    sendErrorReply(res, 502, {
      code: 'WEBHOOK_STATUS_FAILED',
      message: error.message
    });
  }
});

router.get('/ghin/course/metrics', async (_req, res) => {
  const inMemory = getMetricsSnapshot();

  try {
    const durable = await getDurableMetricsSnapshot();
    res.json({
      inMemory,
      durable
    });
  } catch (error) {
    logger.error('Failed to load durable course metrics', { error: error.message });
    res.json({
      inMemory,
      durable: {
        error: error.message
      }
    });
  }
});

router.get(
  '/ghin/course/list',
  [query('page').optional().isInt({ min: 1 }), query('perPage').optional().isInt({ min: 1, max: 100 })],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return sendErrorReply(res, 400, {
        code: 'INVALID_REQUEST',
        message: 'Invalid list query parameters.',
        details: errors.array()
      });
    }

    try {
      await ensureRuntimeSecretsLoaded();
      const page = req.query.page ? Number(req.query.page) : 1;
      const perPage = req.query.perPage ? Number(req.query.perPage) : 25;
      const list = await usaGhinApiClient.listWebhooks({ page, perPage });
      res.json({ page, perPage, list });
    } catch (error) {
      logger.error('Failed to list course webhooks', { error: error.message });
      sendErrorReply(res, 502, {
        code: 'WEBHOOK_LIST_FAILED',
        message: error.message
      });
    }
  }
);

router.post('/ghin/course/test', async (_req, res) => {
  try {
    await ensureRuntimeSecretsLoaded();
    const result = await usaGhinApiClient.testWebhook('course');
    res.json({ type: 'course', result });
  } catch (error) {
    logger.error('Failed to trigger course webhook test', { error: error.message });
    sendErrorReply(res, 502, {
      code: 'WEBHOOK_TEST_FAILED',
      message: error.message
    });
  }
});

router.post('/ghin/gpa/test', async (_req, res) => {
  try {
    await ensureRuntimeSecretsLoaded();
    const result = await usaGhinApiClient.testWebhook('gpa');
    res.json({ type: 'gpa', result });
  } catch (error) {
    logger.error('Failed to trigger GPA webhook test', { error: error.message });
    sendErrorReply(res, 502, {
      code: 'WEBHOOK_TEST_FAILED',
      message: error.message
    });
  }
});

router.post(
  '/ghin/course/ensure',
  [body('callbackUrl').optional().isURL(), body('runTest').optional().isBoolean()],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return sendErrorReply(res, 400, {
        code: 'INVALID_REQUEST',
        message: 'Invalid ensure webhook request body.',
        details: errors.array()
      });
    }

    try {
      await ensureRuntimeSecretsLoaded();
      const result = await ensureCourseWebhook({
        callbackUrl: req.body.callbackUrl,
        runTest: Boolean(req.body.runTest)
      });
      res.json(result);
    } catch (error) {
      logger.error('Failed to ensure course webhook settings', { error: error.message });
      sendErrorReply(res, 500, {
        code: 'WEBHOOK_ENSURE_FAILED',
        message: error.message
      });
    }
  }
);

router.post(
  '/ghin/gpa/ensure',
  [body('callbackUrl').optional().isURL(), body('runTest').optional().isBoolean()],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return sendErrorReply(res, 400, {
        code: 'INVALID_REQUEST',
        message: 'Invalid ensure webhook request body.',
        details: errors.array()
      });
    }

    try {
      await ensureRuntimeSecretsLoaded();
      const result = await ensureGpaWebhook({
        callbackUrl: req.body.callbackUrl,
        runTest: Boolean(req.body.runTest)
      });
      res.json(result);
    } catch (error) {
      logger.error('Failed to ensure GPA webhook settings', { error: error.message });
      sendErrorReply(res, 500, {
        code: 'WEBHOOK_ENSURE_FAILED',
        message: error.message
      });
    }
  }
);

router.post(
  '/ghin/course/reconcile',
  [
    body('courseIds').optional().isArray(),
    body('courseIds.*').optional().isString().trim().notEmpty(),
    body('batchSize').optional().isInt({ min: 1, max: 5000 }),
    body('concurrency').optional().isInt({ min: 1, max: 20 }),
    body('maxWindowMinutes').optional().isInt({ min: 1, max: 1440 }),
    body('startOffset').optional().isInt({ min: 0 })
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return sendErrorReply(res, 400, {
        code: 'INVALID_REQUEST',
        message: 'Invalid reconciliation request body.',
        details: errors.array()
      });
    }

    try {
      const startedAtMs = Date.now();
      await ensureRuntimeSecretsLoaded();
      const requestedIds = Array.isArray(req.body.courseIds)
        ? req.body.courseIds.map((x) => String(x).trim()).filter(Boolean)
        : [];

      if (requestedIds.length > 0) {
        const concurrency = Number(req.body.concurrency || process.env.GHIN_RECONCILIATION_CONCURRENCY || 3);
        logger.info('Course reconciliation started', {
          mode: 'explicit',
          requestedCount: requestedIds.length,
          concurrency
        });

        const summary = await reconcileCourses(requestedIds, {
          runContext: 'api-explicit',
          concurrency
        });

        logger.info('Course reconciliation completed', {
          mode: 'explicit',
          requested: summary.requested,
          updated: summary.updated,
          nochange: summary.nochange,
          notFound: summary.notFound,
          failed: summary.failed,
          durationMs: Date.now() - startedAtMs
        });

        return res.json({ mode: 'explicit', summary });
      }

      const batchSize = Number(req.body.batchSize || process.env.GHIN_RECONCILIATION_BATCH_SIZE || 100);
      const concurrency = Number(req.body.concurrency || process.env.GHIN_RECONCILIATION_CONCURRENCY || 3);
      const maxWindowMinutes = Number(req.body.maxWindowMinutes || 0);
      const startOffset = Number(req.body.startOffset || 0);
      logger.info('Course reconciliation started', {
        mode: 'full-sweep',
        batchSize,
        concurrency,
        maxWindowMinutes,
        startOffset
      });

      const summary = await reconcileAllCandidates({
        batchSize,
        concurrency,
        startOffset,
        maxDurationMs: maxWindowMinutes > 0 ? maxWindowMinutes * 60 * 1000 : 0,
        runContext: 'api-full-sweep'
      });

      logger.info('Course reconciliation completed', {
        mode: 'full-sweep',
        requested: summary.requested,
        updated: summary.updated,
        nochange: summary.nochange,
        notFound: summary.notFound,
        failed: summary.failed,
        completed: summary.completed,
        resumeOffset: summary.resumeOffset,
        durationMs: Date.now() - startedAtMs
      });

      return res.json({
        mode: 'full-sweep',
        summary
      });
    } catch (error) {
      logger.error('Course reconciliation failed', { error: error.message });
      sendErrorReply(res, 500, {
        code: 'RECONCILIATION_FAILED',
        message: error.message
      });
    }
  }
);


router.post('/ghin/course/purge-expired', async (req, res) => {
  try {
    await ensureRuntimeSecretsLoaded();
    const limit = Number(req.body?.limit || req.query?.limit || 500);
    const result = await purgeExpiredCacheCourses({ limit });
    return res.json({ status: 'ok', ...result });
  } catch (error) {
    logger.error('purge-expired failed', { error: error.message });
    return sendCaughtErrorReply(res, error, {
      status: 500,
      code: 'PURGE_EXPIRED_FAILED',
      message: 'Failed to purge expired courses'
    });
  }
});

router.getCourseIdFromPayload = getCourseIdFromPayload;
router.flushCourseWebhookSyncs = flushCourseWebhookSyncs;
module.exports = router;
