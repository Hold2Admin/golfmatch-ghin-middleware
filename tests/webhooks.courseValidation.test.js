const express = require('express');
const request = require('supertest');

const mockLoadSecrets = jest.fn();
const mockGetOrFetchCourse = jest.fn();
const mockMarkCourseCacheInvalidated = jest.fn();
const mockEmitGrokBotEvent = jest.fn();

jest.mock('../src/config/secrets', () => ({
  loadSecrets: (...args) => mockLoadSecrets(...args)
}));

jest.mock('../src/services/grokBotEventWebhook', () => ({
  emitGrokBotEvent: (...args) => mockEmitGrokBotEvent(...args)
}));

jest.mock('../src/services/courseSyncService', () => {
  const actual = jest.requireActual('../src/services/courseSyncService');
  return {
    ...actual,
    getOrFetchCourse: (...args) => mockGetOrFetchCourse(...args),
    markCourseCacheInvalidated: (...args) => mockMarkCourseCacheInvalidated(...args)
  };
});

const { COURSE_VALIDATION_FAILED_CODE, validateCourseForSync } = require('../src/services/courseSyncService');
const webhooksRouter = require('../src/routes/webhooks');

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/webhooks', webhooksRouter);
  return app;
}

describe('USGA course webhook validation handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLoadSecrets.mockResolvedValue({ GHIN_COURSE_WEBHOOK_TOKEN: 'test-token' });
    mockMarkCourseCacheInvalidated.mockResolvedValue();
    mockEmitGrokBotEvent.mockResolvedValue();
  });

  test('validateCourseForSync tags missing hole handicap errors with COURSE_VALIDATION_FAILED', () => {
    const incompleteCourse = {
      courseId: '26633',
      courseName: 'Incomplete Course',
      tees: [
        {
          teeId: '650775',
          teeName: 'White',
          gender: 'M',
          courseRating: 70.1,
          slopeRating: 120,
          par: 72,
          holes: Array.from({ length: 18 }, (_, i) => ({
            holeNumber: i + 1,
            par: 4,
            handicap: null
          }))
        }
      ]
    };

    let caught = null;
    try {
      validateCourseForSync(incompleteCourse);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught.code).toBe(COURSE_VALIDATION_FAILED_CODE);
    expect(caught.message).toContain('missing hole handicap/allocation data');
  });

  test('POST /ghin/course returns 202 ignored and skips Grok Bot alert on COURSE_VALIDATION_FAILED', async () => {
    const validationError = new Error('GHIN course 26633 is missing hole handicap/allocation data for 54 hole rows across 3 tee set(s).');
    validationError.code = COURSE_VALIDATION_FAILED_CODE;
    validationError.failureBucket = 'missing-hole-handicap';
    mockGetOrFetchCourse.mockRejectedValue(validationError);

    const app = createTestApp();
    const res = await request(app)
      .post('/api/v1/webhooks/ghin/course?token=test-token')
      .send({
        object_type: 'course',
        action: 'update',
        webhook_id: 19800001,
        object: { id: 26633 }
      });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      status: 'ignored',
      reason: 'invalid_course_data',
      courseId: '26633',
      error: validationError.message
    });
    expect(mockEmitGrokBotEvent).not.toHaveBeenCalled();
  });

  test('POST /ghin/course still returns 500 and emits alert on unexpected failures', async () => {
    mockGetOrFetchCourse.mockRejectedValue(new Error('Database connection timed out'));

    const app = createTestApp();
    const res = await request(app)
      .post('/api/v1/webhooks/ghin/course?token=test-token')
      .send({
        object_type: 'course',
        action: 'update',
        webhook_id: 19800002,
        object: { id: 24583 }
      });

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('WEBHOOK_PROCESSING_ERROR');
    expect(mockEmitGrokBotEvent).toHaveBeenCalledTimes(1);
    expect(mockEmitGrokBotEvent.mock.calls[0][0].type).toBe('course.webhook.failed');
  });
});
