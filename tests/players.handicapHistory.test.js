const express = require('express');
const request = require('supertest');

const mockLastYear = jest.fn();
const mockByDate = jest.fn();
const mockAll = jest.fn();

jest.mock('../src/services/ghinClient', () => ({
  getGolferHandicapHistoryLastYear: (...args) => mockLastYear(...args),
  getGolferHandicapHistoryByDate: (...args) => mockByDate(...args),
  getGolferHandicapHistory: (...args) => mockAll(...args)
}));

const playersRouter = require('../src/routes/players');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/players', playersRouter);
  return app;
}

describe('GET /api/v1/players/:ghinNumber/handicap-history', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLastYear.mockResolvedValue({ revisions: [{ Value: '7.2', RevDate: '2026-11-15' }] });
    mockByDate.mockResolvedValue({ revisions: [{ Value: '9.4', RevDate: '2025-06-01' }] });
    mockAll.mockResolvedValue({ revisions: [{ Value: '8.1', RevDate: '2024-05-01' }] });
  });

  test('defaults to last_year mode', async () => {
    const res = await request(createApp()).get('/api/v1/players/1234567/handicap-history');
    expect(res.status).toBe(200);
    expect(mockLastYear).toHaveBeenCalledWith('1234567');
    expect(res.body.revisions).toHaveLength(1);
  });

  test('routes by_date mode with from_date and to_date', async () => {
    const res = await request(createApp())
      .get('/api/v1/players/1234567/handicap-history?mode=by_date&from_date=2025-01-01&to_date=2025-12-31');
    expect(res.status).toBe(200);
    expect(mockByDate).toHaveBeenCalledWith('1234567', { from_date: '2025-01-01', to_date: '2025-12-31' });
  });

  test('routes all mode with rev_count', async () => {
    const res = await request(createApp())
      .get('/api/v1/players/1234567/handicap-history?mode=all&rev_count=50');
    expect(res.status).toBe(200);
    expect(mockAll).toHaveBeenCalledWith('1234567', { rev_count: 50 });
  });

  test('rejects invalid mode', async () => {
    const res = await request(createApp())
      .get('/api/v1/players/1234567/handicap-history?mode=bogus');
    expect(res.status).toBe(400);
    expect(mockLastYear).not.toHaveBeenCalled();
  });
});
