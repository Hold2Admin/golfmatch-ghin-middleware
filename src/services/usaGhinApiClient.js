// ============================================================
// USGA GPA API Client
// Handles bearer token auth and outbound request allowlist gate.
//
// Auth model: POST /users/login.json (email + password) → Bearer token
// Token lifetime: ~12 hours. Auto-refreshes on 401 or expiry.
// ============================================================

const config = require('../config');
const { createLogger } = require('../utils/logger');
const { trackDependency } = require('../utils/appinsights');
const { readCourseId } = require('../utils/usgaIds');

const logger = createLogger('usaGhinApiClient');

function tryParseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function buildUsgaApiError(status, method, path, responseText) {
  const parsed = tryParseJson(responseText);
  const playedAtErrors = Array.isArray(parsed?.errors?.played_at) ? parsed.errors.played_at : [];
  const outOfSeasonMessage = playedAtErrors.find((message) =>
    String(message || '').toLowerCase().includes('active score posting season')
  );

  if (outOfSeasonMessage) {
    return Object.assign(new Error(outOfSeasonMessage), {
      status,
      code: 'OUT_OF_POSTING_SEASON',
      responsePayload: parsed || responseText
    });
  }

  return Object.assign(
    new Error(`USGA API ${status} on ${method} ${path}: ${responseText}`),
    {
      status,
      code: status >= 500 ? 'USGA_API_UPSTREAM_ERROR' : 'USGA_API_REQUEST_REJECTED',
      responsePayload: parsed || responseText
    }
  );
}

/**
 * True when USGA rejected GET /courses/:id.json with HTTP 400 {"errors":{"course_id":"is invalid"}}
 * (or array form), which USGA returns for retired/deactivated course IDs.
 */
function isUsgaCourseRetiredError(error) {
  if (!error || error.code !== 'USGA_API_REQUEST_REJECTED' || Number(error.status) !== 400) {
    return false;
  }
  const payload = error.responsePayload;
  if (!payload || typeof payload !== 'object' || !payload.errors || typeof payload.errors !== 'object') {
    return false;
  }
  const courseIdError = payload.errors.course_id;
  if (typeof courseIdError === 'string') {
    return courseIdError.trim().toLowerCase() === 'is invalid';
  }
  if (Array.isArray(courseIdError)) {
    return courseIdError.some((entry) => typeof entry === 'string' && entry.trim().toLowerCase() === 'is invalid');
  }
  return false;
}

function getRequestTimeoutMs() {
  const timeout = Number(process.env.GHIN_API_TIMEOUT_MS || config.ghin.timeout || 10000);
  return Number.isFinite(timeout) && timeout > 0 ? timeout : 10000;
}

// USGA answers 429 when a burst passes its rate limit (Sunday catalog tee check 12/6/26: 11,834 of
// 13,834 courses failed in 10 minutes because every call after the first 429 failed at once).
// Wait what USGA's Retry-After says (or back off 2s, 4s, 8s, 16s, 32s) and send the same call again;
// after the last attempt the 429 surfaces to the caller like any other USGA error.
const RATE_LIMIT_MAX_RETRIES = 5;
const RATE_LIMIT_BASE_DELAY_MS = 2000;

function rateLimitDelayMs(response, attempt) {
  const retryAfterSeconds = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    return retryAfterSeconds * 1000;
  }
  return RATE_LIMIT_BASE_DELAY_MS * (2 ** attempt);
}

async function fetchUsgaWithRateLimitRetry(url, options) {
  let response = await fetchWithTimeout(url, options);
  for (let attempt = 0; response.status === 429 && attempt < RATE_LIMIT_MAX_RETRIES; attempt += 1) {
    const delayMs = rateLimitDelayMs(response, attempt);
    logger.warn('USGA rate limit (429); waiting before retry', { attempt: attempt + 1, delayMs });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    response = await fetchWithTimeout(url, options);
  }
  return response;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = getRequestTimeoutMs()) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  const method = String(options.method || 'GET').toUpperCase();
  let parsedHost = 'usga-ghin';
  let parsedPath = url;
  try {
    const parsed = new URL(String(url));
    parsedHost = parsed.host || parsedHost;
    // Path only — drop query (may contain tokens); keep method+pathname for digs.
    parsedPath = `${method} ${parsed.pathname}`;
  } catch {
    parsedPath = `${method} ${String(url).split('?')[0]}`;
  }

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    trackDependency(parsedHost, parsedPath, Date.now() - started, response.ok, response.status);
    return response;
  } catch (error) {
    const isAbort = error && error.name === 'AbortError';
    trackDependency(parsedHost, parsedPath, Date.now() - started, false, isAbort ? 408 : 0);
    if (isAbort) {
      throw Object.assign(
        new Error(`USGA API timeout after ${timeoutMs}ms for ${url}`),
        { code: 'USGA_API_TIMEOUT' }
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function getApiBaseUrl() {
  return process.env.GHIN_API_BASE_URL || config.ghin.baseUrl;
}

function getSandboxEmail() {
  return process.env.GHIN_SANDBOX_EMAIL || config.ghin.sandboxEmail;
}

function getSandboxPassword() {
  return process.env.GHIN_SANDBOX_PASSWORD || config.ghin.sandboxPassword;
}

function getWebhookBaseUrl() {
  return process.env.GHIN_WEBHOOK_BASE_URL || null;
}

// ============================================================
// Outbound allowlist — only these METHOD + path patterns may
// be called against the USGA API. Blocks any accidental or
// injected calls outside the approved endpoint surface.
// ============================================================
const ALLOWLIST = [
  { method: 'POST', pattern: /^\/users\/login\.json$/ },
  { method: 'GET',  pattern: /^\/golfers\/search\.json$/ },
  { method: 'GET',  pattern: /^\/golfers\/\d+\.json$/ },
  { method: 'GET',  pattern: /^\/golfers\/\d+\/privacy_settings\.json$/ },
  { method: 'GET',  pattern: /^\/golfers\/\d+\/scores\.json$/ },
  { method: 'GET',  pattern: /^\/golfers\/\d+\/handicap_history\.json$/ },
  { method: 'GET',  pattern: /^\/golfers\/\d+\/handicap_history_by_date\.json$/ },
  { method: 'GET',  pattern: /^\/golfers\/\d+\/handicap_history_last_year\.json$/ },
  { method: 'GET',  pattern: /^\/golfers\/\d+\/revision_scores\.json$/ },
  { method: 'GET',  pattern: /^\/clubs\/\d+\/hi_roster\.json$/ },
  { method: 'GET',  pattern: /^\/courses\/search\.json$/ },
  { method: 'GET',  pattern: /^\/courses\/\d+\.json$/ },
  { method: 'GET',  pattern: /^\/Courses\/[^/]+\/TeeSetRatingsForScorePosting\.json$/ },
  { method: 'GET',  pattern: /^\/users\/accesses\.json$/ },
  { method: 'POST', pattern: /^\/scores\/hbh\.json$/ },
  { method: 'POST', pattern: /^\/scores\/adjusted\.json$/ },
  { method: 'POST', pattern: /^\/scores\.json$/ },
  { method: 'GET',  pattern: /^\/scores\/search\.json$/ },
  { method: 'GET',  pattern: /^\/scores\/[^/]+\.json$/ },
  { method: 'GET',  pattern: /^\/course_handicaps\.json$/ },
  { method: 'POST', pattern: /^\/manual_course_handicap\.json$/ },
  { method: 'POST', pattern: /^\/playing_handicaps\.json$/ },
  { method: 'POST', pattern: /^\/users\/golfers\/\d+\/request_golfer_product_access\.json$/ },
  { method: 'POST', pattern: /^\/users\/\d+\/golfers\/\d+\/update_golfer_product_access_status\.json$/ },
  { method: 'DELETE', pattern: /^\/users\/golfers\/\d+\/revoke_golfer_product_access\.json$/ },
  { method: 'GET',  pattern: /^\/user\/webhook_settings\.json$/ },
  { method: 'PATCH',pattern: /^\/user\/webhook_settings\.json$/ },
  { method: 'DELETE',pattern: /^\/user\/webhook_settings\.json$/ },
  { method: 'GET',  pattern: /^\/user\/webhook_settings\/test\.json$/ },
  { method: 'GET',  pattern: /^\/user\/webhooks\.json$/ },
];

/**
 * Check if a METHOD + path combination is on the allowlist.
 * Query string is stripped before matching.
 */
function isAllowlisted(method, path) {
  const normalizedPath = path.split('?')[0];
  return ALLOWLIST.some(
    e => e.method === method.toUpperCase() && e.pattern.test(normalizedPath)
  );
}

// ============================================================
// Token cache
// ============================================================
let _tokenCache = null; // { token: string, userId: string|null, expiresAt: number }
let _tokenRefreshPromise = null;

async function getToken() {
  if (_tokenCache && _tokenCache.expiresAt > Date.now() + 60_000) {
    return _tokenCache.token;
  }

  if (_tokenRefreshPromise) {
    return _tokenRefreshPromise;
  }

  return _refreshToken();
}

async function getVendorUserId() {
  if (_tokenCache && _tokenCache.userId && _tokenCache.expiresAt > Date.now() + 60_000) {
    return _tokenCache.userId;
  }

  await _refreshToken();
  if (!_tokenCache?.userId) {
    throw new Error('USGA login response missing vendor user id');
  }

  return _tokenCache.userId;
}

async function _refreshToken() {
  if (_tokenRefreshPromise) {
    return _tokenRefreshPromise;
  }

  _tokenRefreshPromise = (async () => {
  const sandboxEmail = getSandboxEmail();
  const sandboxPassword = getSandboxPassword();
  const baseUrl = getApiBaseUrl();

  if (!sandboxEmail || !sandboxPassword) {
    throw new Error('GHIN sandbox credentials are missing (GHIN_SANDBOX_EMAIL / GHIN_SANDBOX_PASSWORD).');
  }

  const url = `${baseUrl}/users/login.json`;
  const response = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      user: {
        email: sandboxEmail,
        password: sandboxPassword,
        remember_me: true
      }
    })
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`USGA login failed (${response.status}): ${text}`);
  }

  const data = await response.json();
  // USGA returns the token at data.token or nested under data.user.token
  const token = data.token ?? data.user?.token;
  const userId = data.user?.id ?? data.id ?? null;
  if (!token) throw new Error('USGA login response missing token field');

  // Cache for 11.5 hours (token lasts ~12 hours per docs)
  _tokenCache = { token, userId: userId != null ? String(userId) : null, expiresAt: Date.now() + 11.5 * 60 * 60 * 1000 };
  logger.debug('USGA bearer token refreshed');
  return token;
  })();

  try {
    return await _tokenRefreshPromise;
  } finally {
    _tokenRefreshPromise = null;
  }
}

// ============================================================
// Core request helper
// ============================================================
async function request(method, path, params = {}) {
  if (!isAllowlisted(method, path)) {
    logger.warn('Blocked outbound USGA request — not allowlisted', {
      method,
      path,
      env: config.env
    });
    throw Object.assign(
      new Error(`USGA API call not allowlisted: ${method} ${path}`),
      { code: 'not_allowlisted' }
    );
  }

  const token = await getToken();

  const url = new URL(`${getApiBaseUrl()}${path}`);
  if (method === 'GET') {
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== null) url.searchParams.set(k, v);
    });
  }

  const fetchOptions = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  };
  if (method !== 'GET' && Object.keys(params).length) {
    fetchOptions.body = JSON.stringify(params);
  }

  let response = await fetchUsgaWithRateLimitRetry(url.toString(), fetchOptions);

  // Retry once on 401 — token may have expired mid-session
  if (response.status === 401) {
    _tokenCache = null;
    const freshToken = await _refreshToken();
    fetchOptions.headers.Authorization = `Bearer ${freshToken}`;
    response = await fetchUsgaWithRateLimitRetry(url.toString(), fetchOptions);
  }

  if (!response.ok) {
    const text = await response.text();
    throw buildUsgaApiError(response.status, method, path, text);
  }

  return response.json();
}

/**
 * Same as request(), but allows overriding base URL for endpoints hosted
 * on GHIN app API host (webhook settings/list/test).
 */
async function requestWithBase(method, path, params = {}, baseUrlOverride = null) {
  if (!baseUrlOverride) {
    return request(method, path, params);
  }

  if (!isAllowlisted(method, path)) {
    logger.warn('Blocked outbound USGA request — not allowlisted', {
      method,
      path,
      env: config.env
    });
    throw Object.assign(
      new Error(`USGA API call not allowlisted: ${method} ${path}`),
      { code: 'not_allowlisted' }
    );
  }

  const token = await getToken();

  const url = new URL(`${baseUrlOverride}${path}`);
  if (method === 'GET') {
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== null) url.searchParams.set(k, v);
    });
  }

  const fetchOptions = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  };
  if (method !== 'GET' && Object.keys(params).length) {
    fetchOptions.body = JSON.stringify(params);
  }

  let response = await fetchUsgaWithRateLimitRetry(url.toString(), fetchOptions);

  if (response.status === 401) {
    _tokenCache = null;
    const freshToken = await _refreshToken();
    fetchOptions.headers.Authorization = `Bearer ${freshToken}`;
    response = await fetchUsgaWithRateLimitRetry(url.toString(), fetchOptions);
  }

  if (!response.ok) {
    const text = await response.text();
    throw buildUsgaApiError(response.status, method, path, text);
  }

  return response.json();
}

// ============================================================
// Golfer endpoints
// ============================================================

/**
 * Fetch a single golfer by GHIN number.
 * Returns normalized player or null if not found.
 */
async function getGolfer(ghinNumber) {
  const data = await request('GET', '/golfers/search.json', {
    page: 1,
    per_page: 25,
    golfer_id: ghinNumber,
  });
  // USGA returns one row per club membership and flags exactly one as the golfer's home club
  // (checked 10/25/26 on all 465 Fore Play golfers: one home row each; 447 Active, 18 with no Active club).
  const homeRow = _findHomeClubRow(data.golfers);
  const isHomeRowReturned = homeRow !== undefined;
  return isHomeRowReturned ? _normalizeGolfer(homeRow) : null;
}

// The single source for which club row describes a golfer: the row USGA flags is_home_club.
function _findHomeClubRow(rows) {
  return rows.find((g) => g.is_home_club === true);
}

/**
 * Fetch many golfers with as few USGA calls as possible. USGA golfers/search accepts a
 * comma-separated golfer_id list (spec: "send all golfer IDs separated by ','"), max 100 rows
 * per page. One golfer can return several rows (one per club membership), so IDs go in chunks
 * of 25 and each chunk pages until a short page. Returns Map(ghinNumber -> normalized golfer)
 * built from the home club row, like getGolfer. IDs not returned are absent (not found).
 */
const BULK_GOLFER_CHUNK = 25;
const BULK_GOLFER_PER_PAGE = 100;
const BULK_GOLFER_MAX_PAGES = 5;

async function getGolfersBulk(ghinNumbers) {
  const ids = [...new Set((ghinNumbers || []).map((n) => String(n ?? '').trim()).filter(Boolean))];
  const rowsById = new Map();
  const chunks = [];
  for (let i = 0; i < ids.length; i += BULK_GOLFER_CHUNK) {
    chunks.push(ids.slice(i, i + BULK_GOLFER_CHUNK));
  }
  // The chunks (two for a 50-golfer batch) go to USGA together instead of one after another.
  await Promise.all(chunks.map(async (chunk) => {
    const wanted = new Set(chunk);
    for (let page = 1; page <= BULK_GOLFER_MAX_PAGES; page += 1) {
      const data = await request('GET', '/golfers/search.json', {
        page,
        per_page: BULK_GOLFER_PER_PAGE,
        golfer_id: chunk.join(','),
      });
      const golfers = data.golfers ?? [];
      for (const g of golfers) {
        const id = String(g.ghin ?? g.id ?? '').trim();
        if (!wanted.has(id)) continue;
        if (!rowsById.has(id)) rowsById.set(id, []);
        rowsById.get(id).push(g);
      }
      if (golfers.length < BULK_GOLFER_PER_PAGE) break;
    }
  }));
  const result = new Map();
  rowsById.forEach((rows, id) => {
    const homeRow = _findHomeClubRow(rows);
    const isHomeRowReturned = homeRow !== undefined;
    if (isHomeRowReturned) {
      result.set(id, _normalizeGolfer(homeRow));
    } else {
      console.warn(`[usga] golfers/search returned no home club row for ${id}; treated as not found`);
    }
  });
  return result;
}

/**
 * Search golfers by GHIN number or supported name/location filters.
 * Returns array of normalized players.
 */
// USGA returns at most 100 golfers per page (asking for more still returns 100).
const GOLFER_SEARCH_USGA_PAGE_SIZE = 100;

async function searchGolfers(params) {
  const wanted = params.perPage ?? 20;
  // USGA sorts by name when asked, so every page (and the first `wanted`) is already alphabetical.
  const query = { per_page: Math.min(wanted, GOLFER_SEARCH_USGA_PAGE_SIZE), sorting_criteria: 'full_name', order: 'asc' };
  if (params.ghinNumber) query.golfer_id = params.ghinNumber;
  if (params.firstName)  query.first_name = params.firstName;
  if (params.lastName)   query.last_name  = params.lastName;
  if (params.email)      query.email      = params.email;
  if (params.state)      query.state      = params.state;
  if (params.country)    query.country    = params.country;
  // USGA /golfers/search.json documents status default Active. Omitting it still returns Inactive
  // rows (verified 11/4/26 on Burnet/Bhandary NY), so name searches must send Active to match
  // USGA Add Golfers. ID lookups leave status unset so an inactive GHIN can still be fetched.
  if (params.status) {
    query.status = params.status;
  } else if (!params.ghinNumber) {
    query.status = 'Active';
  }

  // Page 1 first: a short page means USGA has no more. When it is full, the other pages that
  // `wanted` spans are fetched together instead of one after another (a 300-golfer name search
  // waited on three USGA calls in a row), and the result stops at the first short page.
  const firstPageRows = await _fetchGolferSearchPage(query, 1);
  const isFirstPageFull = firstPageRows.length === query.per_page;
  const pageCount = Math.ceil(wanted / query.per_page);
  const laterPageNumbers = Array.from({ length: pageCount - 1 }, (_, index) => index + 2);
  const laterPages = isFirstPageFull
    ? await Promise.all(laterPageNumbers.map((page) => _fetchGolferSearchPage(query, page)))
    : [];
  const golfers = [...firstPageRows];
  for (const rows of laterPages) {
    golfers.push(...rows);
    if (rows.length < query.per_page) break;
  }
  return golfers.slice(0, wanted).map(_normalizeGolfer);
}

// One USGA golfers/search page. USGA answers a search with no matches as an empty golfers list (getGolfer reads it the same way).
async function _fetchGolferSearchPage(query, page) {
  const data = await request('GET', '/golfers/search.json', { ...query, page });
  return data.golfers;
}

// ============================================================
// Course endpoints
// ============================================================

/**
 * Fetch full course by GHIN course id.
 * Returns normalized course or null if not found.
 */
async function getCourse(courseId) {
  const data = await request('GET', `/courses/${courseId}.json`);
  if (!data || !data.Facility || !Array.isArray(data.TeeSets)) return null;
  return _normalizeCourse(data, String(courseId));
}

async function getCoursePostingSeason(courseId) {
  const data = await request('GET', `/courses/${courseId}.json`);
  if (!data) return null;
  return _normalizeCoursePostingSeason(data, String(courseId));
}

/**
 * Course location from USGA's course record (Facility.GeoLocation*).
 * Returns null when USGA has no course, or a location with null coordinates when USGA has none on file.
 */
async function getCourseLocation(courseId) {
  const data = await request('GET', `/courses/${courseId}.json`);
  if (!data || !data.Facility) return null;
  return _normalizeCourseLocation(data.Facility, String(courseId));
}

function _normalizeCourseLocation(facility, courseId) {
  const latitude = Number(facility.GeoLocationLatitude);
  const longitude = Number(facility.GeoLocationLongitude);
  const hasCoordinates = Number.isFinite(latitude) && Number.isFinite(longitude)
    && facility.GeoLocationLatitude !== null && facility.GeoLocationLongitude !== null;
  return {
    courseId,
    latitude: hasCoordinates ? latitude : null,
    longitude: hasCoordinates ? longitude : null,
    formattedAddress: typeof facility.GeoLocationFormattedAddress === 'string' ? facility.GeoLocationFormattedAddress : null,
  };
}

function _normalizePostingHoleCount(value) {
  const parsed = Number(value);
  return parsed === 9 ? 9 : 18;
}

function _normalizePostingGender(value) {
  const normalized = String(value || '').trim().toUpperCase();
  if (normalized === 'W' || normalized === 'F') return 'F';
  return 'M';
}

function _normalizePostingRatingType(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'front') return 'Front';
  if (normalized === 'back') return 'Back';
  return 'Total';
}

function _normalizePostingTeeSetSide(ratingType) {
  if (ratingType === 'Front') return 'F9';
  if (ratingType === 'Back') return 'B9';
  return 'All18';
}

function _normalizeCourseTeePostingRow(row) {
  const ratingType = _normalizePostingRatingType(row?.RatingType);
  return {
    teeSetRatingId: row?.TeeSetRatingId != null ? String(row.TeeSetRatingId) : null,
    teeSetStatus: row?.TeeSetStatus ?? null,
    displayName: row?.DisplayName ?? null,
    gender: _normalizePostingGender(row?.Gender),
    teeSetRatingName: row?.TeeSetRatingName ?? null,
    legacyCrpTeeId: row?.LegacyCRPTeeId != null ? String(row.LegacyCRPTeeId) : null,
    ratingType,
    teeSetSide: _normalizePostingTeeSetSide(ratingType),
    courseRating: row?.CourseRating ?? null,
    slopeRating: row?.SlopeRating ?? null,
    bogeyRating: row?.BogeyRating ?? null,
    strokeAllocation: typeof row?.StrokeAllocation === 'boolean' ? row.StrokeAllocation : null,
    totalPar: row?.TotalPar ?? null,
  };
}

function _buildCourseTeePostingRowKey(row) {
  return [
    row?.TeeSetRatingId ?? '',
    row?.RatingType ?? '',
    row?.DisplayName ?? '',
    row?.TotalPar ?? '',
    Array.isArray(row?.Holes) ? row.Holes.length : ''
  ].join('|');
}

function _dedupeCourseTeePostingRows(rows) {
  const seen = new Set();
  const deduped = [];

  for (const row of rows) {
    const key = _buildCourseTeePostingRowKey(row);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(row);
  }

  return deduped;
}

async function _fetchCourseTeePostingEligibility(courseId, numberOfHoles, teeSetStatus, gender) {
  const data = await request(
    'GET',
    `/Courses/${encodeURIComponent(courseId)}/TeeSetRatingsForScorePosting.json`,
    {
      gender,
      number_of_holes: numberOfHoles,
      tee_set_status: teeSetStatus
    }
  );

  return Array.isArray(data) ? data : [];
}

async function getCourseTeePostingEligibility(courseId, options = {}) {
  const normalizedCourseId = readCourseId(courseId);

  const normalizedGender = _normalizePostingGender(options.gender);
  const normalizedHoleCount = _normalizePostingHoleCount(options.numberOfHoles);
  const normalizedTeeSetStatus = String(options.teeSetStatus || 'Active').trim() || 'Active';

  if (normalizedHoleCount === 9) {
    const [directRows, eighteenHoleRows] = await Promise.all([
      _fetchCourseTeePostingEligibility(normalizedCourseId, 9, normalizedTeeSetStatus, normalizedGender),
      _fetchCourseTeePostingEligibility(normalizedCourseId, 18, normalizedTeeSetStatus, normalizedGender)
    ]);

    const eighteenHoleSideRows = eighteenHoleRows.filter((row) => {
      const ratingType = _normalizePostingRatingType(row?.RatingType);
      return ratingType === 'Front' || ratingType === 'Back';
    });

    return _dedupeCourseTeePostingRows([
      ...directRows,
      ...eighteenHoleSideRows
    ]).map(_normalizeCourseTeePostingRow);
  }

  return _fetchCourseTeePostingEligibility(
    normalizedCourseId,
    normalizedHoleCount,
    normalizedTeeSetStatus,
    normalizedGender
  ).then((rows) => rows.map(_normalizeCourseTeePostingRow));
}

/**
 * Search courses using USGA courses/search endpoint.
 * Returns normalized lightweight results.
 */
async function searchCourses(params) {
  const query = {
    page: params.page ?? 1,
    per_page: params.perPage ?? 20
  };

  if (params.courseName) query.name = params.courseName;
  if (params.state) {
    query.country = params.country ?? 'USA';
    // Default to US- prefix if no country prefix present (GHIN supports CA-, MX-, etc.)
    const state = String(params.state).trim();
    query.state = state.includes('-') ? state : `US-${state}`;
    if (!query.name) query.name = '';
  }
  if (params.facilityId) query.facility_id = params.facilityId;

  const data = await request('GET', '/courses/search.json', query);
  const courses = data.courses ?? [];
  return courses.map(_normalizeCourseSearchResult);
}

// ============================================================
// Golfer product access endpoints
// ============================================================

async function requestGolferProductAccess(ghinNumber, email) {
  const golferId = String(ghinNumber || '').trim();
  if (!golferId) {
    throw new Error('GHIN number is required');
  }
  if (!email || !String(email).trim()) {
    throw new Error('Golfer email is required');
  }

  return request(
    'POST',
    `/users/golfers/${encodeURIComponent(golferId)}/request_golfer_product_access.json`,
    { email: String(email).trim() }
  );
}

async function updateGolferProductAccessStatus(ghinNumber, status) {
  const golferId = String(ghinNumber || '').trim();
  const nextStatus = String(status || '').trim().toLowerCase();
  if (!golferId) {
    throw new Error('GHIN number is required');
  }
  if (!['pending', 'approved', 'inactive'].includes(nextStatus)) {
    throw new Error('Invalid golfer product access status');
  }

  const vendorUserId = await getVendorUserId();
  return request(
    'POST',
    `/users/${encodeURIComponent(vendorUserId)}/golfers/${encodeURIComponent(golferId)}/update_golfer_product_access_status.json?gpa_status=${encodeURIComponent(nextStatus)}`,
    {}
  );
}

async function revokeGolferProductAccess(ghinNumber) {
  const golferId = String(ghinNumber || '').trim();
  if (!golferId) {
    throw new Error('GHIN number is required');
  }

  return request(
    'DELETE',
    `/users/golfers/${encodeURIComponent(golferId)}/revoke_golfer_product_access.json`,
    {}
  );
}

const GPA_ACCESS_LIST_PER_PAGE = 100;
const GPA_ACCESS_LIST_MAX_PAGES = 20;

function normalizeGpaListStatus(rawStatus) {
  const status = String(rawStatus || '').trim().toLowerCase();
  return ['pending', 'approved', 'inactive'].includes(status) ? status : 'inactive';
}

/**
 * Every golfer access on Fore Play's USGA partner account.
 * USGA ignores golfer_id on /users/accesses.json and returns the whole list,
 * so the list is paged until a page adds no new golfers.
 */
async function listGolferProductAccesses() {
  const byGolferId = new Map();
  for (let page = 1; page <= GPA_ACCESS_LIST_MAX_PAGES; page += 1) {
    const data = await request('GET', '/users/accesses.json', {
      page,
      per_page: GPA_ACCESS_LIST_PER_PAGE
    });
    const golfers = Array.isArray(data?.golfers) ? data.golfers : [];
    let added = 0;
    for (const entry of golfers) {
      const golferId = String(entry?.golfer?.id || '').trim();
      if (!golferId || byGolferId.has(golferId)) {
        continue;
      }
      byGolferId.set(golferId, {
        ghinNumber: golferId,
        status: normalizeGpaListStatus(entry?.user_access?.gpa_status),
        userAccessId: entry?.user_access?.id ? String(entry.user_access.id) : null,
        golferName: entry?.user_access?.golfer_name || null
      });
      added += 1;
    }
    if (added === 0 || golfers.length < GPA_ACCESS_LIST_PER_PAGE) {
      break;
    }
  }
  return Array.from(byGolferId.values());
}

/**
 * One golfer's access on the partner account. A golfer who is not on USGA's
 * list has no access ('none'); never borrow another golfer's entry.
 */
async function getGolferProductAccessStatus(ghinNumber) {
  const golferId = String(ghinNumber || '').trim();
  if (!golferId) {
    throw new Error('GHIN number is required');
  }

  const accesses = await listGolferProductAccesses();
  const matched = accesses.find((entry) => entry.ghinNumber === golferId) || null;

  return {
    ghinNumber: golferId,
    status: matched ? matched.status : 'none',
    userAccessId: matched ? matched.userAccessId : null,
    golferName: matched ? matched.golferName : null,
    hasAccess: Boolean(matched)
  };
}

// ============================================================
// Webhook endpoints
// ============================================================

async function getWebhookSettings() {
  return requestWithBase('GET', '/user/webhook_settings.json', {}, getWebhookBaseUrl());
}

async function updateWebhookSettings(payload) {
  return requestWithBase('PATCH', '/user/webhook_settings.json', payload, getWebhookBaseUrl());
}

async function deleteWebhookSettings() {
  return requestWithBase('DELETE', '/user/webhook_settings.json', {}, getWebhookBaseUrl());
}

async function testWebhook(type) {
  return requestWithBase('GET', '/user/webhook_settings/test.json', { type }, getWebhookBaseUrl());
}

async function listWebhooks(params = {}) {
  const page = params.page || 1;
  const perPage = params.perPage || 25;
  return requestWithBase('GET', '/user/webhooks.json', { page, per_page: perPage }, getWebhookBaseUrl());
}

async function postScore(mode, payload) {
  const normalizedMode = String(mode || '').trim().toLowerCase();
  if (!['hbh', 'adjusted'].includes(normalizedMode)) {
    throw new Error('Unsupported GHIN score posting mode');
  }

  const endpoint = normalizedMode === 'adjusted'
    ? '/scores/adjusted.json'
    : '/scores/hbh.json';

  return request('POST', endpoint, payload);
}

async function searchScores(params = {}) {
  const query = {
    page: params.page ?? 1,
    per_page: params.per_page ?? params.perPage ?? 25
  };

  if (params.golfer_id) query.golfer_id = params.golfer_id;
  // USGA score search filters by play date with from_date_played / to_date_played (day-exact);
  // it ignores played_at_from / played_at_to, so map our route params onto USGA's names.
  if (params.played_at_from) query.from_date_played = params.played_at_from;
  if (params.played_at_to) query.to_date_played = params.played_at_to;
  if (params.mode) query.mode = params.mode;
  // USGA score search filters (verified 10/25/26): score type (H, A, T, P, E) and score status.
  if (params.score_type) query.score_type = params.score_type;
  if (params.statuses) query.statuses = params.statuses;

  return request('GET', '/scores/search.json', query);
}

async function getScore(scoreId) {
  const normalizedScoreId = String(scoreId || '').trim();
  if (!normalizedScoreId) {
    throw new Error('scoreId is required');
  }

  return request('GET', `/scores/${encodeURIComponent(normalizedScoreId)}.json`);
}


async function getGolferPrivacySettings(golferId) {
  const normalizedGolferId = String(golferId || '').trim();
  if (!/^\d{1,10}$/.test(normalizedGolferId)) {
    throw Object.assign(new Error('golferId must be 1-10 digits'), { status: 400, code: 'INVALID_GOLFER_ID' });
  }
  return request('GET', `/golfers/${encodeURIComponent(normalizedGolferId)}/privacy_settings.json`);
}

async function getGolferScores(golferId, params = {}) {
  const normalizedGolferId = String(golferId || '').trim();
  if (!/^\d{1,10}$/.test(normalizedGolferId)) {
    throw Object.assign(new Error('golferId must be 1-10 digits'), { status: 400, code: 'INVALID_GOLFER_ID' });
  }

  const query = {};
  const clubId = params.club_id ?? params.clubId;
  if (clubId !== undefined && clubId !== null && String(clubId).trim() !== '') {
    query.club_id = String(clubId).trim();
  }

  // Pass through unchanged USGA payload (includes scoring_record_visibility fields).
  return request('GET', `/golfers/${encodeURIComponent(normalizedGolferId)}/scores.json`, query);
}


/**
 * USGA Handicap Index revision history for a golfer (raw USGA payload).
 */
async function getGolferHandicapHistory(golferId, params = {}) {
  const id = String(golferId || '').trim();
  if (!/^\d{1,10}$/.test(id)) {
    throw Object.assign(new Error('golferId must be 1-10 digits'), { status: 400, code: 'INVALID_GOLFER_ID' });
  }
  return request('GET', `/golfers/${encodeURIComponent(id)}/handicap_history.json`, params);
}

/**
 * USGA Handicap Index revisions for a golfer over a period (raw USGA payload).
 */
async function getGolferHandicapHistoryByDate(golferId, params = {}) {
  const id = String(golferId || '').trim();
  if (!/^\d{1,10}$/.test(id)) {
    throw Object.assign(new Error('golferId must be 1-10 digits'), { status: 400, code: 'INVALID_GOLFER_ID' });
  }
  return request('GET', `/golfers/${encodeURIComponent(id)}/handicap_history_by_date.json`, params);
}

/**
 * USGA Handicap Index revisions for a golfer over the last year (raw USGA payload).
 */
async function getGolferHandicapHistoryLastYear(golferId, params = {}) {
  const id = String(golferId || '').trim();
  if (!/^\d{1,10}$/.test(id)) {
    throw Object.assign(new Error('golferId must be 1-10 digits'), { status: 400, code: 'INVALID_GOLFER_ID' });
  }
  return request('GET', `/golfers/${encodeURIComponent(id)}/handicap_history_last_year.json`, params);
}

/**
 * Every golfer in a club with their Handicap Index revision as of a date (raw USGA payload).
 */
async function getClubHandicapIndexRosterAsOf(clubId, asOfDate, params = {}) {
  const id = String(clubId || '').trim();
  if (!/^\d{1,10}$/.test(id)) {
    throw Object.assign(new Error('clubId must be 1-10 digits'), { status: 400, code: 'INVALID_CLUB_ID' });
  }
  return request('GET', `/clubs/${encodeURIComponent(id)}/hi_roster.json`, { as_of_date: asOfDate, page: 1, per_page: 100, ...params });
}


function _normalizeSupportingTeeSetSide(value) {
  const normalized = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  if (normalized === 'F9') return 'F9';
  if (normalized === 'B9') return 'B9';
  return 'All18';
}

function _normalizeSupportingPlayingTeeSetSide(value) {
  const normalized = _normalizeSupportingTeeSetSide(value);
  return normalized === 'All18' ? 'All 18' : normalized;
}

function _normalizeCourseHandicapTeeSet(row) {
  return {
    teeSetId: row?.tee_set_id != null ? String(row.tee_set_id) : null,
    name: row?.name ?? null,
    gender: row?.gender ?? null,
    ratings: Array.isArray(row?.ratings)
      ? row.ratings.map((rating) => ({
          teeSetSide: _normalizeSupportingTeeSetSide(rating?.tee_set_side),
          courseRating: Number.isFinite(Number(rating?.course_rating)) ? Number(rating.course_rating) : null,
          slopeRating: Number.isFinite(Number(rating?.slope_rating)) ? Number(rating.slope_rating) : null,
          courseHandicap: Number.isFinite(Number(rating?.course_handicap)) ? Number(rating.course_handicap) : null,
          courseHandicapDisplay: rating?.course_handicap_display != null ? String(rating.course_handicap_display) : null,
          par: Number.isFinite(Number(rating?.par)) ? Number(rating.par) : null,
        }))
      : []
  };
}

async function getCourseHandicaps(params = {}) {
  const courseId = readCourseId(params.courseId);
  const golferId = params.golferId != null ? String(params.golferId).trim() : '';
  const handicapIndex = params.handicapIndex != null ? String(params.handicapIndex).trim() : '';

  if (!golferId && !handicapIndex) {
    throw new Error('golferId or handicapIndex is required');
  }

  const data = await request('GET', '/course_handicaps.json', {
    course_id: courseId,
    golfer_id: golferId || undefined,
    handicap_index: handicapIndex || undefined,
    played_at: params.playedAt || undefined,
  });

  return Array.isArray(data?.tee_sets)
    ? data.tee_sets.map(_normalizeCourseHandicapTeeSet)
    : [];
}

function _normalizeManualCourseHandicapResponse(data) {
  const course = data?.manual_course_handicap ?? null;
  const playing = data?.manual_playing_handicap ?? null;

  return {
    courseHandicap: Number.isFinite(Number(course?.course_handicap)) ? Number(course.course_handicap) : null,
    courseHandicapDisplay: course?.course_handicap_display != null ? String(course.course_handicap_display) : null,
    playingHandicap: Number.isFinite(Number(playing?.playing_handicap)) ? Number(playing.playing_handicap) : null,
    playingHandicapDisplay: playing?.playing_handicap_display != null ? String(playing.playing_handicap_display) : null,
  };
}

async function getManualCourseHandicap(params = {}) {
  const golferId = params.golferId != null ? String(params.golferId).trim() : '';
  const handicapIndex = params.handicapIndex != null ? String(params.handicapIndex).trim() : '';
  const courseRating = params.courseRating != null ? String(params.courseRating).trim() : '';
  const slopeRating = params.slopeRating != null ? String(params.slopeRating).trim() : '';
  const par = params.par != null ? String(params.par).trim() : '';
  const numberOfHoles = params.numberOfHoles != null ? String(params.numberOfHoles).trim() : '';

  if (!golferId && !handicapIndex) {
    throw new Error('golferId or handicapIndex is required');
  }
  if (!courseRating || !slopeRating || !par) {
    throw new Error('courseRating, slopeRating, and par are required');
  }

  const data = await request('POST', '/manual_course_handicap.json', {
    golfer_id: golferId || undefined,
    handicap_index: handicapIndex || undefined,
    course_rating: courseRating,
    slope_rating: slopeRating,
    par,
    number_of_holes: numberOfHoles || undefined,
    handicap_allowance: params.handicapAllowance != null ? String(params.handicapAllowance).trim() : undefined,
  });

  return _normalizeManualCourseHandicapResponse(data);
}

function _normalizePlayingHandicapAllowanceRow(allowanceKey, allowanceData, requestGolfers = []) {
  const normalizedAllowance = Number(allowanceKey);
  const golferEntries = requestGolfers.map((golfer, index) => {
    const expectedKey = golfer?.golfer_id != null
      ? String(golfer.golfer_id)
      : `manual_golfer_${index + 1}`;
    const row = allowanceData?.[expectedKey] || null;
    return {
      key: expectedKey,
      golferId: golfer?.golfer_id != null ? String(golfer.golfer_id) : null,
      handicapIndex: golfer?.handicap_index != null ? String(golfer.handicap_index) : null,
      teeSetId: golfer?.tee_set_id != null ? String(golfer.tee_set_id) : null,
      teeSetSide: _normalizeSupportingTeeSetSide(golfer?.tee_set_side),
      playingHandicap: Number.isFinite(Number(row?.playing_handicap)) ? Number(row.playing_handicap) : null,
      playingHandicapDisplay: row?.playing_handicap_display != null ? String(row.playing_handicap_display) : null,
      shotsOff: row?.shots_off != null ? String(row.shots_off) : null,
    };
  });

  return {
    allowance: Number.isFinite(normalizedAllowance) ? normalizedAllowance : allowanceKey,
    golfers: golferEntries,
  };
}

async function getPlayingHandicaps(golfers = []) {
  if (!Array.isArray(golfers) || golfers.length === 0) {
    throw new Error('At least one golfer payload is required');
  }

  const payloadGolfers = golfers.map((golfer) => {
    const normalized = {
      tee_set_id: golfer?.teeSetId != null ? String(golfer.teeSetId).trim() : golfer?.tee_set_id != null ? String(golfer.tee_set_id).trim() : null,
      tee_set_side: _normalizeSupportingPlayingTeeSetSide(golfer?.teeSetSide ?? golfer?.tee_set_side),
    };

    if (!normalized.tee_set_id) {
      throw new Error('Each golfer must include teeSetId');
    }

    if (golfer?.golferId != null || golfer?.golfer_id != null) {
      normalized.golfer_id = String(golfer.golferId ?? golfer.golfer_id).trim();
    } else if (golfer?.handicapIndex != null || golfer?.handicap_index != null) {
      normalized.handicap_index = String(golfer.handicapIndex ?? golfer.handicap_index).trim();
    } else {
      throw new Error('Each golfer must include golferId or handicapIndex');
    }

    return normalized;
  });

  const data = await request('POST', '/playing_handicaps.json', {
    golfers: payloadGolfers
  });

  return Object.entries(data || {})
    .filter(([key]) => /^\d+$/.test(String(key)))
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([allowanceKey, allowanceData]) => _normalizePlayingHandicapAllowanceRow(allowanceKey, allowanceData, payloadGolfers));
}

// ============================================================
// Normalization
// ============================================================

/**
 * Convert USGA golfer shape → our NormalizedPlayer shape.
 *
 * USGA plus-handicap representation:
 *   "+1.0" or "P1.0" = golfer is better than scratch
 *   We store these as negative floats (lower HI = better player).
 */
function _normalizeGolfer(g) {
  const hiModified = Boolean(g.hi_modified);
  const hiWithdrawn = Boolean(g.hi_withdrawn);
  const hiValue = g.hi_value ?? null;
  const handicapIndexDisplay = _normalizeHandicapDisplay(
    g.hi_display ?? g.handicap_index ?? g.hi ?? null,
    { hiModified, hiWithdrawn, hiValue }
  );
  const handicapIndex = _parseHandicapIndex(g.handicap_index ?? g.hi_display ?? g.hi ?? null);
  const lowHi = _parseHandicapIndex(g.low_hi !== undefined ? String(g.low_hi) : null);
  const lowHiDisplay = String(g.low_hi_display ?? g.low_hi ?? '').trim() || null;
  // USGA golfer search returns rev_date (revision) and low_hi_date (Low H.I. date) — distinct fields.
  const revisionRaw = g.rev_date ?? g.revision_date ?? g.last_revision_date ?? null;
  const lowHiDateRaw = g.low_hi_date ?? g.low_handicap_index_date ?? null;
  const status = _normalizeGolferStatus(g.status, {
    hiModified,
    hiWithdrawn,
    hiValue,
    handicapIndexDisplay
  });

  return {
    ghinNumber:       String(g.ghin ?? g.id ?? ''),
    firstName:        g.first_name  ?? '',
    lastName:         g.last_name   ?? '',
    email:            g.email       ?? null,
    clubName:         g.club_name   ?? null,
    clubId:           g.club_id     != null ? String(g.club_id)         : null,
    associationId:    g.association_id != null ? String(g.association_id) : null,
    // This row's club state. primary_club_state is the golfer's home club, so it only describes this row's
    // club when is_home_club is true. USGA's own state field is the golfer's mailing address, not the club.
    state:            g.is_home_club ? (String(g.primary_club_state ?? '').trim() || null) : null,
    isHomeClub:       g.is_home_club === true,
    handicapIndex:    handicapIndex !== null ? String(handicapIndex) : null,
    handicapIndexDisplay,
    handicapFlags: {
      modified: hiModified,
      withdrawn: hiWithdrawn,
      noHandicap: handicapIndexDisplay === 'NH'
    },
    lowHandicapIndex: lowHi,
    lowHandicapIndexDisplay: lowHiDisplay,
    lowHandicapIndexDate: lowHiDateRaw ? String(lowHiDateRaw).slice(0, 10) : null,
    trendIndicator:   g.hi_trend    ?? null,
    lastRevisionDate: revisionRaw ? new Date(revisionRaw).toISOString() : null,
    gender:           g.gender      ?? null,
    status,
    membershipStatus: (g.status ?? '').trim().toLowerCase() || null
  };
}

/**
 * Parse USGA handicap index string to numeric.
 * "+1.0" / "P1.0"  → -1.0  (plus handicap, better than scratch)
 * "9.4"            → 9.4
 * null/undefined   → null
 */
function _parseHandicapIndex(raw) {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;

  const upper = str.toUpperCase();
  if (upper === 'NH' || upper === 'WD') {
    return null;
  }

  const normalized = upper.endsWith('M') ? str.slice(0, -1).trim() : str;
  if (normalized.startsWith('+') || normalized.toUpperCase().startsWith('P')) {
    const plusValue = parseFloat(normalized.replace(/^[+Pp]/, ''));
    return Number.isFinite(plusValue) ? -plusValue : null;
  }

  const parsed = parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function _normalizeHandicapDisplay(raw, { hiModified = false, hiWithdrawn = false, hiValue = null } = {}) {
  if (hiWithdrawn) {
    return 'WD';
  }

  const value = String(raw ?? '').trim();
  const upper = value.toUpperCase();
  if (!value) {
    if (hiValue === 999) return 'NH';
    return null;
  }

  if (upper === 'NH' || hiValue === 999) {
    return 'NH';
  }

  if (upper === 'WD') {
    return 'WD';
  }

  if (hiModified && !upper.endsWith('M')) {
    return `${value}M`;
  }

  return value;
}

function _normalizeGolferStatus(status, { hiModified = false, hiWithdrawn = false, hiValue = null, handicapIndexDisplay = null } = {}) {
  const normalizedStatus = String(status ?? '').trim().toLowerCase();
  const normalizedDisplay = String(handicapIndexDisplay ?? '').trim().toUpperCase();

  if (hiWithdrawn || normalizedDisplay === 'WD') {
    return 'withdrawn';
  }

  if (normalizedDisplay === 'NH' || hiValue === 999) {
    return 'no-handicap';
  }

  if (hiModified || normalizedDisplay.endsWith('M')) {
    return 'modified';
  }

  if (normalizedStatus) {
    return normalizedStatus;
  }

  return 'unknown';
}

function _normalizeState(raw) {
  if (raw === null || raw === undefined) return null;
  const state = String(raw).trim();
  if (!state) return null;

  if (/^[A-Za-z]{2}$/.test(state)) {
    return state.toUpperCase();
  }

  const usPrefix = state.match(/^US[-_\s]?([A-Za-z]{2})$/i);
  if (usPrefix) {
    return usPrefix[1].toUpperCase();
  }

  return state;
}

function _normalizeIso(raw) {
  if (raw === null || raw === undefined) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function _composeCourseDisplayName(facilityName, courseName, fullName = null) {
  const facility = facilityName ? String(facilityName).trim() : '';
  const course = courseName ? String(courseName).trim() : '';
  const full = fullName ? String(fullName).trim() : '';

  if (full) {
    return full;
  }

  if (!facility) {
    return course || null;
  }

  if (!course) {
    return facility;
  }

  if (facility.localeCompare(course, undefined, { sensitivity: 'accent' }) === 0) {
    return facility;
  }

  if (course.toLowerCase().includes(facility.toLowerCase())) {
    return course;
  }

  return `${facility} - ${course}`;
}

function _normalizeCoursePostingSeason(data, courseId) {
  const facility = data.Facility ?? {};
  const season = data.Season ?? {};
  const rawCourseName = data.CourseName ?? data.Name ?? facility.CourseName ?? facility.Name ?? null;
  const facilityName = facility.FacilityName ?? facility.Name ?? data.FacilityName ?? null;

  return {
    courseId: String(courseId),
    courseName: _composeCourseDisplayName(facilityName, rawCourseName),
    facilityName,
    state: _normalizeState(data.CourseState ?? data.State ?? facility.State),
    seasonName: season.SeasonName ?? null,
    seasonStartDate: season.SeasonStartDate ?? null,
    seasonEndDate: season.SeasonEndDate ?? null,
    isAllYear: Boolean(season.IsAllYear)
  };
}

function _normalizeCourse(data, courseId) {
  const facility = data.Facility ?? {};
  const teeSets = data.TeeSets ?? [];
  const rawCourseName = data.CourseName ?? data.Name ?? facility.CourseName ?? facility.Name ?? null;
  const facilityName = facility.FacilityName ?? facility.Name ?? data.FacilityName ?? null;
  const displayName = _composeCourseDisplayName(facilityName, rawCourseName);

  return {
    courseId,
    courseName: displayName,
    facilityName,
    displayName,
    shortCourseName: rawCourseName ?? null,
    city: data.CourseCity ?? data.City ?? facility.City ?? null,
    state: _normalizeState(data.CourseState ?? data.State ?? facility.State),
    country: data.Country ?? null,
    facilityId: facility.FacilityId != null ? String(facility.FacilityId) : null,
    lastUpdatedUtc: _normalizeIso(
      data.UpdatedOn
      ?? data.LastUpdatedUtc
      ?? data.LastUpdatedAt
      ?? data.LastModifiedUtc
      ?? data.LastModifiedAt
      ?? facility.UpdatedOn
      ?? facility.LastUpdatedUtc
      ?? facility.LastUpdatedAt
    ),
    tees: teeSets.map((tee, idx) => {
      const ratings = tee.Ratings ?? [];
      const totalRating = ratings.find(r => String(r.RatingType).toLowerCase() === 'total');
      const frontRating = ratings.find(r => String(r.RatingType).toLowerCase() === 'front');
      const backRating = ratings.find(r => String(r.RatingType).toLowerCase() === 'back');
      // A rating GHIN does not send is written as NULL, never another rating.
      const hasTotalRating = totalRating !== undefined;
      const hasFrontRating = frontRating !== undefined;
      const hasBackRating = backRating !== undefined;

      const holes = (tee.Holes ?? []).map(h => ({
        holeNumber: h.Number,
        par: h.Par,
        handicap: h.Allocation,
        yardage: h.Length
      }));

      const f9Holes = holes.filter(h => h.holeNumber >= 1 && h.holeNumber <= 9);
      const b9Holes = holes.filter(h => h.holeNumber >= 10 && h.holeNumber <= 18);

      return {
        teeId: tee.TeeSetRatingId != null ? String(tee.TeeSetRatingId) : `TEE-${idx + 1}`,
        teeName: tee.TeeSetRatingName ?? null,
        gender: (tee.Gender || '').toUpperCase().startsWith('M') ? 'M' : 'W',
        isDefault: idx === 0,
        teeSetSide: tee.TeeSetSide ?? 'All18',
        courseRating: hasTotalRating ? totalRating.CourseRating : null,
        slope: hasTotalRating ? totalRating.SlopeRating : null,
        par: tee.TotalPar ?? null,
        yardage: tee.TotalYardage ?? null,
        courseRatingF9: hasFrontRating ? frontRating.CourseRating : null,
        slopeRatingF9: hasFrontRating ? frontRating.SlopeRating : null,
        parF9: f9Holes.length === 9 ? f9Holes.reduce((s, h) => s + (h.par || 0), 0) : null,
        yardageF9: f9Holes.length === 9 ? f9Holes.reduce((s, h) => s + (h.yardage || 0), 0) : null,
        courseRatingB9: hasBackRating ? backRating.CourseRating : null,
        slopeRatingB9: hasBackRating ? backRating.SlopeRating : null,
        parB9: b9Holes.length === 9 ? b9Holes.reduce((s, h) => s + (h.par || 0), 0) : null,
        yardageB9: b9Holes.length === 9 ? b9Holes.reduce((s, h) => s + (h.yardage || 0), 0) : null,
        holes
      };
    })
  };
}

function _normalizeCourseSearchResult(c) {
  const facilityName = c.FacilityName ?? null;
  const rawCourseName = c.CourseName ?? null;
  const displayName = _composeCourseDisplayName(facilityName, rawCourseName, c.FullName ?? null);
  return {
    courseId: c.CourseID != null ? String(c.CourseID) : null,
    courseName: displayName,
    facilityName,
    displayName,
    shortCourseName: rawCourseName ?? null,
    city: c.City ?? null,
    state: c.State ?? null,
    country: c.Country ?? null,
    facilityId: c.FacilityID != null ? String(c.FacilityID) : null,
    lastUpdatedUtc: c.UpdatedOn ? new Date(c.UpdatedOn).toISOString() : null
  };
}

module.exports = {
  getGolfer,
  getGolfersBulk,
  searchGolfers,
  getCourse,
  isUsgaCourseRetiredError,
  getCoursePostingSeason,
  getCourseLocation,
  getCourseTeePostingEligibility,
  searchCourses,
  postScore,
  searchScores,
  getScore,
  getGolferPrivacySettings,
  getGolferScores,
  getGolferHandicapHistory,
  getGolferHandicapHistoryByDate,
  getGolferHandicapHistoryLastYear,
  getClubHandicapIndexRosterAsOf,
  getCourseHandicaps,
  getManualCourseHandicap,
  getPlayingHandicaps,
  requestGolferProductAccess,
  getGolferProductAccessStatus,
  listGolferProductAccesses,
  updateGolferProductAccessStatus,
  revokeGolferProductAccess,
  getWebhookSettings,
  updateWebhookSettings,
  deleteWebhookSettings,
  testWebhook,
  listWebhooks,
  isAllowlisted
};
