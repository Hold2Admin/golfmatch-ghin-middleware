const executedQueries = [];

jest.mock('../src/services/database', () => {
  class MockTransaction {
    async begin() {}
    async commit() {}
    async rollback() {}
    request() {
      const req = {
        input() {
          return req;
        },
        async query(sqlText) {
          executedQueries.push(sqlText);
          return { recordset: [{ teesDurationMs: 1, holesDurationMs: 1 }] };
        }
      };
      return req;
    }
  }

  return {
    connect: jest.fn(async () => ({})),
    query: jest.fn(async () => []),
    sql: {
      Transaction: MockTransaction,
      VarChar: () => 'VarChar',
      NVarChar: () => 'NVarChar',
      DateTime2: 'DateTime2',
      MAX: 'MAX'
    }
  };
});

const { upsertCourseToCache } = require('../src/services/courseSyncService');

beforeEach(() => {
  executedQueries.length = 0;
});

test('mergeCacheCourseChildren locks GHIN_Tees, GHIN_CourseTees, and GHIN_Holes with UPDLOCK, HOLDLOCK', async () => {
  await upsertCourseToCache({
    courseId: '14489',
    courseName: 'Test Course',
    shortCourseName: 'Test',
    facilityId: '999',
    facilityName: 'Test Club',
    city: 'Austin',
    state: 'TX',
    country: 'USA',
    tees: [
      {
        teeId: '55501',
        teeName: 'Blue',
        teeSetSide: 'All18',
        gender: 'M',
        isDefault: true,
        courseRating: 72.1,
        slope: 130,
        par: 72,
        yardage: 6500,
        courseRatingF9: 36.0,
        slopeRatingF9: 129,
        parF9: 36,
        yardageF9: 3250,
        courseRatingB9: 36.1,
        slopeRatingB9: 131,
        parB9: 36,
        yardageB9: 3250,
        holes: [
          { holeNumber: 1, par: 4, handicap: 5, yardage: 400 }
        ]
      }
    ]
  });

  const childMergeSql = executedQueries.find((q) => q.includes('INSERT INTO dbo.GHIN_Holes'));
  expect(childMergeSql).toBeDefined();
  expect(childMergeSql).toMatch(/FROM dbo\.GHIN_Tees target WITH \(UPDLOCK, HOLDLOCK\)\s+INNER JOIN #StageTees src/);
  expect(childMergeSql).toMatch(/LEFT JOIN dbo\.GHIN_Tees target WITH \(UPDLOCK, HOLDLOCK\)\s+ON target\.TeeId = src\.TeeId/);
  expect(childMergeSql).toMatch(/LEFT JOIN dbo\.GHIN_CourseTees target WITH \(UPDLOCK, HOLDLOCK\)\s+ON target\.CourseId = src\.CourseId/);
  expect(childMergeSql).toMatch(/LEFT JOIN dbo\.GHIN_Holes target WITH \(UPDLOCK, HOLDLOCK\)\s+ON target\.TeeId = src\.TeeId/);
  expect(childMergeSql).toMatch(/DELETE target\s+FROM dbo\.GHIN_Tees target WITH \(UPDLOCK, HOLDLOCK\)/);
  expect(childMergeSql).toMatch(/FROM dbo\.GHIN_CourseTees remaining WITH \(UPDLOCK, HOLDLOCK\)/);
});
