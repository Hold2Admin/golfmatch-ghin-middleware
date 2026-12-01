const webhooksRouter = require('../src/routes/webhooks');

const { getCourseIdFromPayload } = webhooksRouter;

describe('getCourseIdFromPayload', () => {
  test('reads CourseID / course_id / courseId from USGA payload.object', () => {
    expect(getCourseIdFromPayload({
      object_type: 'Course',
      action: 'update',
      object: { CourseID: 8221 }
    })).toBe('8221');

    expect(getCourseIdFromPayload({
      object_type: 'TeeSet',
      action: 'update',
      object: { course_id: 14914, id: 999999 }
    })).toBe('14914');

    expect(getCourseIdFromPayload({
      object_type: 'TeeSet',
      action: 'update',
      object: { CourseId: '37054', TeeSetRatingId: 123456 }
    })).toBe('37054');
  });

  test('reads object.id only when object_type is course', () => {
    expect(getCourseIdFromPayload({
      object_type: 'course',
      action: 'update',
      object: { id: 8221 }
    })).toBe('8221');

    expect(getCourseIdFromPayload({
      object_type: 'Course',
      action: 'update',
      object: { ID: 8221 }
    })).toBe('8221');

    // Never treat a TeeSet or Facility id as a CourseId
    expect(getCourseIdFromPayload({
      object_type: 'TeeSet',
      action: 'update',
      object: { id: 999999 }
    })).toBeNull();

    expect(getCourseIdFromPayload({
      object_type: 'Facility',
      action: 'update',
      object: { id: 5555 }
    })).toBeNull();
  });

  test('reads nested object.course and legacy top-level/course/data shapes', () => {
    expect(getCourseIdFromPayload({
      object_type: 'TeeSet',
      object: { course: { course_id: '4201' } }
    })).toBe('4201');

    expect(getCourseIdFromPayload({ courseId: '100' })).toBe('100');
    expect(getCourseIdFromPayload({ course: { CourseID: 200 } })).toBe('200');
    expect(getCourseIdFromPayload({ data: { course_id: '300' } })).toBe('300');
  });

  test('returns null for activation/test pings without course id', () => {
    expect(getCourseIdFromPayload({
      success: true,
      webhook_key: 'abc',
      webhook_id: 1,
      webhook_sent_at: '2026-11-30T00:00:00Z',
      environment: 'production'
    })).toBeNull();
  });
});
