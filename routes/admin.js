const express = require('express');
const router = express.Router();

// Conditions box: one rule per line; leading bullets, dashes or asterisks
// pasted from a club's page are dropped (the event page adds its own).
function cleanConditions(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.replace(/^\s*[*•\-–]\s*/, '').trim()).filter(Boolean);
  return lines.length ? lines.join('\n') : null;
}
const pool = require('../db/pool');
const asyncHandler = require('../lib/asyncHandler');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const { geocodeAddress } = require('../lib/geocode');
const { purgeOldSubmissions } = require('../lib/retention');
const { extractScorecardFromImage, deriveTotals, isScorecard } = require('../lib/scorecard');
const { toCsv, parseCsv, decodeUpload } = require('../lib/csv');
const { parseEntryFee } = require('../lib/fees');
const { COUNTY_NAMES } = require('../lib/site');
const { courseFigures, slugifyCourse } = require('../lib/courses');
const { isScriptedPage } = require('../lib/pagewatch');
const linkOrNull = v => { const t = (v || '').trim(); return /^https?:\/\//i.test(t) ? t : null; };


function slugify(str) {
  return str
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

// Fields that hold JSON and need parsing from a textarea on save
function parseJsonField(value) {
  if (!value || !value.trim()) return null;
  try {
    return JSON.parse(value);
  } catch (e) {
    return { __parse_error: e.message, __raw: value };
  }
}

// Event scorecard is an override of the club's card: only saved when the
// "override for this event" box is ticked, otherwise cleared so the event
// falls back to the club scorecard.
function eventScorecardFromForm(b) {
  if (b.override_scorecard !== 'on') return null;
  return parseJsonField(b.scorecard);
}

// ---------- Dashboard ----------
router.get('/', asyncHandler(async (req, res) => {
  purgeOldSubmissions(pool).catch(err => console.error('Retention sweep failed:', err.message));

  const [{ rows: eventCount }, { rows: clubCount }, { rows: pendingCount }, { rows: pendingClubAccounts }, { rows: pendingSuggestions }, { rows: newPageChanges }] = await Promise.all([
    pool.query(`SELECT COUNT(*) FROM events`),
    pool.query(`SELECT COUNT(*) FROM clubs WHERE archived_at IS NULL`),
    pool.query(`SELECT COUNT(*) FROM submissions WHERE status = 'pending'`),
    pool.query(`SELECT COUNT(*) FROM club_users WHERE status = 'pending'`),
    pool.query(`SELECT COUNT(*) FROM club_suggestions WHERE status = 'pending'`),
    pool.query(`SELECT COUNT(*) FROM page_changes WHERE seen_at IS NULL`)
  ]);
  res.render('admin/dashboard', {
    eventCount: eventCount[0].count,
    clubCount: clubCount[0].count,
    pendingCount: pendingCount[0].count,
    pendingClubAccounts: pendingClubAccounts[0].count,
    pendingSuggestions: pendingSuggestions[0].count,
    newPageChanges: newPageChanges[0].count,
    manualChecksDue: (await manualCheckList()).filter(r => r.due).length
  });
}));

// ---------- Events ----------
router.get('/events', asyncHandler(async (req, res) => {
  // Sort by date (default, newest first) or club. Only these exact values reach the SQL.
  const sort = req.query.sort === 'club' ? 'club' : 'date';
  const dir = req.query.dir === 'asc' ? 'asc' : req.query.dir === 'desc' ? 'desc' : (sort === 'club' ? 'asc' : 'desc');
  const d = dir === 'asc' ? 'ASC' : 'DESC';
  const orderBy = sort === 'club'
    ? `LOWER(c.name) ${d}, e.date_start DESC, e.title`
    : `e.date_start ${d}, LOWER(c.name), e.title`;
  const { rows: events } = await pool.query(
    `SELECT e.id, e.title, e.slug, e.date_start, e.status, c.name AS club_name
     FROM events e JOIN clubs c ON c.id = e.club_id
     ORDER BY ${orderBy}`
  );
  // Past tentative events can be cleared in bulk. Events that have an entry
  // form are never touched: deleting one would also delete its sign-ups.
  const { rows: [counts] } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE f.id IS NULL)::int AS removable,
       COUNT(*) FILTER (WHERE f.id IS NOT NULL)::int AS kept
     FROM events e
     LEFT JOIN event_forms f ON f.event_id = e.id
     WHERE e.status = 'tentative' AND e.date_start < CURRENT_DATE`
  );
  const removed = req.query.removed !== undefined ? Number(req.query.removed) || 0 : null;
  res.render('admin/events-list', { events, removable: counts.removable, kept: counts.kept, removed, sort, dir });
}));

// The event's course: one of the club's other courses, or NULL for the main
// course. Ignored unless the course belongs to the event's club.
async function saveEventCourse(eventId, clubId, courseId) {
  let id = Number(courseId) || null;
  if (id) {
    const { rows } = await pool.query(`SELECT 1 FROM club_courses WHERE id = $1 AND club_id = $2`, [id, clubId]);
    if (!rows.length) id = null;
  }
  await pool.query(`UPDATE events SET course_id = $1 WHERE id = $2`, [id, eventId]);
}

async function allCourseOptions() {
  const { rows } = await pool.query(
    `SELECT cc.id, cc.club_id, cc.name FROM club_courses cc JOIN clubs c ON c.id = cc.club_id
     WHERE c.archived_at IS NULL ORDER BY cc.club_id, cc.sort_order, cc.name`
  );
  const { rows: mains } = await pool.query(
    `SELECT id, main_course_name FROM clubs WHERE main_course_name IS NOT NULL AND archived_at IS NULL`
  );
  return { courseOptions: rows, mainNames: Object.fromEntries(mains.map(m => [m.id, m.main_course_name])) };
}

// The fee box and the tiers box together: typed tiers win, otherwise tiers
// are read from the fee box ("Members £10, Visitors £30"). A bad entry comes
// back as { error } to show on the form instead of failing the save.
function feeFromForm(b) {
  const typed = parseJsonField(b.entry_fee_tiers);
  if (typed && typed.__parse_error) {
    return { error: 'The fee tiers box is not valid JSON. Leave it blank, or use the form [{"label":"Member","amount":12},{"label":"Non-member","amount":15}].' };
  }
  const parsed = parseEntryFee(b.entry_fee);
  if (parsed.error) return parsed;
  return { fee: parsed.fee, tiers: typed || parsed.tiers };
}

// Show the event form again with what was typed and a message, so nothing
// has to be re-entered. existing is the saved event when editing, else null.
async function renderEventFormError(res, b, existing, error) {
  const typed = parseJsonField(b.entry_fee_tiers);
  const event = { ...(existing || {}), ...b, entry_fee_tiers: typed && !typed.__parse_error ? typed : null };
  const isNew = !existing;
  const clubId = Number(event.club_id) || 0;
  const { rows: clubs } = await pool.query(`SELECT id, name FROM clubs WHERE archived_at IS NULL OR id = $1 ORDER BY name`, [clubId]);
  const { rows: organisers } = await pool.query(`SELECT id, name FROM organisers ORDER BY name`);
  const { rows: updates } = isNew ? { rows: [] }
    : await pool.query(`SELECT * FROM event_updates WHERE event_id = $1 ORDER BY created_at DESC`, [existing.id]);
  const { rows: clubCard } = clubId
    ? await pool.query(`SELECT id, name, scorecard, par, yardage FROM clubs WHERE id = $1`, [clubId])
    : { rows: [] };
  res.status(400).render('admin/event-form', {
    event, clubs, organisers, isNew, updates, clubCard: clubCard[0] || null, error, ...(await allCourseOptions())
  });
}

// Club names from imports differ in case and punctuation ("Vale Of Llangollen")
function clubKey(name) {
  return String(name || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');
}

// Turn a submission into starting values for the New event form
function eventFromSubmission(sub, clubs) {
  const d = sub.raw_data || {};
  const notes = String(d.notes || '');
  const key = clubKey(d.club_name);
  const club = key && (clubs.find(c => clubKey(c.name) === key)
    || clubs.find(c => clubKey(c.name).includes(key) || key.includes(clubKey(c.name))));
  const type = notes.split(/\.\s*(?:BRS listing|Detail):/i)[0].trim();
  const holes = notes.match(/Holes:\s*(\d{1,2})/i);
  // Standard format: a bare "Junior Open" becomes "<Club> Junior Open".
  let title = String(d.event_title || '').trim();
  const shortClub = club ? club.name.replace(/\s+(Golf\s+(Club|Course|Links)|Golf\s*&\s*Country\s+Club)\s*$/i, '').trim() : '';
  // "Junior Open 9 Hole Competition" -> "Mold Junior Open (9 holes)": the club can run
  // a 9 and an 18 hole round on the same day, so the titles must tell them apart.
  const titleHoles = title.match(/\b(\d{1,2})[\s-]*holes?\b/i);
  // "9 Hole Junior Open - Blue Tees" -> "Haverfordwest Junior Open (9 holes, Blue Tees)": the
  // hole count and any tee or section note go in brackets, so two rounds on one day stay apart.
  const juniorOpen = /\bjuniors?\s+open\b/i;
  const clubWords = shortClub.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const note = title.replace(/\b\d{1,2}[\s-]*holes?\b/i, '').replace(juniorOpen, '')
    .replace(clubWords ? new RegExp('\\b' + clubWords + '\\b', 'i') : /$^/, '')
    .replace(/\bcomp\w*\b/i, '').replace(/[-–:,()]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (shortClub && juniorOpen.test(title) && (titleHoles || /\s[-–]\s/.test(title))) {
    const bits = [titleHoles ? `${titleHoles[1]} holes` : null, note || null].filter(Boolean);
    title = `${shortClub} Junior Open (${bits.join(', ')})`;
  } else if (shortClub && /^juniors?\s+open\b/i.test(title)) {
    title = title.replace(/^juniors?\s+open\b/i, `${shortClub} Junior Open`);
  }
  // Start time from "Time: 11:30 am - 12:00 pm" in the BRS notes
  const t = notes.match(/Time:\s*(\d{1,2}):(\d{2})\s*(am|pm)/i);
  let startTime = '';
  if (t) {
    let h = Number(t[1]) % 12;
    if (/pm/i.test(t[3])) h += 12;
    startTime = String(h).padStart(2, '0') + ':' + t[2];
  }
  return {
    submission_id: sub.id,
    title,
    club_id: club ? club.id : null,
    date_start: /^\d{4}-\d{2}-\d{2}/.test(d.event_date || '') ? String(d.event_date).slice(0, 10) : null,
    entry_fee: d.entry_fee || '',
    entry_url: /^https?:\/\//i.test(d.entry_info || '') ? d.entry_info : '',
    format: type && type.length < 80 ? type : '',
    start_time: startTime,
    // The title's hole count wins: BRS often says 18 on a 9 hole round
    holes: titleHoles ? Number(titleHoles[1]) : (holes ? Number(holes[1]) : null)
  };
}

router.get('/events/new', asyncHandler(async (req, res) => {
  const { rows: clubs } = await pool.query(`SELECT id, name FROM clubs WHERE archived_at IS NULL ORDER BY name`);
  const { rows: organisers } = await pool.query(`SELECT id, name FROM organisers ORDER BY name`);
  let event = {};
  let submission = null;
  const subId = parseInt(req.query.submission, 10);
  if (subId > 0) {
    const { rows } = await pool.query(`SELECT * FROM submissions WHERE id = $1`, [subId]);
    if (rows.length) {
      submission = rows[0];
      event = eventFromSubmission(submission, clubs);
    }
  }
  res.render('admin/event-form', { event, submission, clubs, organisers, isNew: true, clubCard: null, ...(await allCourseOptions()) });
}));

router.post('/events', asyncHandler(async (req, res) => {
  const b = req.body;
  const slug = b.slug ? slugify(b.slug) : slugify(`${b.title}-${b.club_name_hint || ''}-${b.date_start}`);
  const f = feeFromForm(b);
  if (f.error) return renderEventFormError(res, b, null, f.error);

  const { rows } = await pool.query(
    `INSERT INTO events (
      title, slug, club_id, organiser_id, date_start, date_end, start_time,
      age_category, age_cutoff_date, gender, format, holes, junior_tees_note,
      entry_fee, entry_deadline, registration_opens, accompanying_adult_required,
      organiser_contact, hcp_allowance_info, hcp_index_limit, catering, prizes,
      yardage, par, entry_url, entry_email, entry_phone, entry_fee_tiers,
      scorecard, status
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
    RETURNING id`,
    [
      b.title, slug, b.club_id || null, b.organiser_id || null, b.date_start, b.date_end || null, b.start_time || null,
      b.age_category || null, b.age_cutoff_date || null, b.gender || null, b.format || null, b.holes || null, b.junior_tees_note || null,
      f.fee, b.entry_deadline || null, b.registration_opens || null, b.accompanying_adult_required === 'on',
      b.organiser_contact || null, b.hcp_allowance_info || null, b.hcp_index_limit || null, b.catering || null, b.prizes || null,
      b.yardage || null, b.par || null, b.entry_url || null, b.entry_email || null, b.entry_phone || null,
      JSON.stringify(f.tiers),
      JSON.stringify(eventScorecardFromForm(b)),
      b.status || 'confirmed'
    ]
  );

  await pool.query(`UPDATE events SET conditions = $1, entries_not_open = $2, entries_closed = $3 WHERE id = $4`, [cleanConditions(b.conditions), b.entries_not_open === 'on', b.entries_closed === 'on', rows[0].id]);
  await saveEventCourse(rows[0].id, b.club_id, b.course_id);
  const subId = parseInt(b.submission_id, 10);
  if (subId > 0) {
    await pool.query(`UPDATE submissions SET status = 'approved', linked_event_id = $1 WHERE id = $2`, [rows[0].id, subId]);
  }
  res.redirect(`/admin/events/${rows[0].id}/edit`);
}));

router.get('/events/:id/edit', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`SELECT * FROM events WHERE id = $1`, [req.params.id]);
  if (!rows.length) return res.status(404).send('Event not found');
  const { rows: clubs } = await pool.query(
    `SELECT id, name FROM clubs WHERE archived_at IS NULL OR id = $1 ORDER BY name`, [rows[0].club_id]
  );
  const { rows: organisers } = await pool.query(`SELECT id, name FROM organisers ORDER BY name`);
  const { rows: updates } = await pool.query(
    `SELECT * FROM event_updates WHERE event_id = $1 ORDER BY created_at DESC`,
    [req.params.id]
  );
  const { rows: clubCard } = await pool.query(
    `SELECT id, name, scorecard, par, yardage FROM clubs WHERE id = $1`, [rows[0].club_id]
  );
  res.render('admin/event-form', { event: rows[0], clubs, organisers, isNew: false, updates, clubCard: clubCard[0] || null, ...(await allCourseOptions()) });
}));

router.post('/events/:id/update', asyncHandler(async (req, res) => {
  const b = req.body;
  const slug = slugify(b.slug);
  const f = feeFromForm(b);
  if (f.error) {
    const { rows: [existing] } = await pool.query(`SELECT * FROM events WHERE id = $1`, [req.params.id]);
    if (!existing) return res.status(404).send('Event not found');
    return renderEventFormError(res, b, existing, f.error);
  }

  await pool.query(
    `UPDATE events SET
      title=$1, slug=$2, club_id=$3, organiser_id=$4, date_start=$5, date_end=$6, start_time=$7,
      age_category=$8, age_cutoff_date=$9, gender=$10, format=$11, holes=$12, junior_tees_note=$13,
      entry_fee=$14, entry_deadline=$15, registration_opens=$16, accompanying_adult_required=$17,
      organiser_contact=$18, hcp_allowance_info=$19, hcp_index_limit=$20, catering=$21, prizes=$22,
      yardage=$23, par=$24, entry_url=$25, entry_email=$26, entry_phone=$27, entry_fee_tiers=$28,
      scorecard=$29, status=$30, updated_at=now()
     WHERE id = $31`,
    [
      b.title, slug, b.club_id || null, b.organiser_id || null, b.date_start, b.date_end || null, b.start_time || null,
      b.age_category || null, b.age_cutoff_date || null, b.gender || null, b.format || null, b.holes || null, b.junior_tees_note || null,
      f.fee, b.entry_deadline || null, b.registration_opens || null, b.accompanying_adult_required === 'on',
      b.organiser_contact || null, b.hcp_allowance_info || null, b.hcp_index_limit || null, b.catering || null, b.prizes || null,
      b.yardage || null, b.par || null, b.entry_url || null, b.entry_email || null, b.entry_phone || null,
      JSON.stringify(f.tiers),
      JSON.stringify(eventScorecardFromForm(b)),
      b.status || 'confirmed',
      req.params.id
    ]
  );
  await pool.query(`UPDATE events SET conditions = $1, entries_not_open = $2, entries_closed = $3 WHERE id = $4`, [cleanConditions(b.conditions), b.entries_not_open === 'on', b.entries_closed === 'on', req.params.id]);

  await saveEventCourse(req.params.id, b.club_id, b.course_id);
  res.redirect(`/admin/events/${req.params.id}/edit?saved=1`);
}));

router.post('/events/:id/delete', asyncHandler(async (req, res) => {
  // a submission linked to this event goes back to the queue rather than blocking the delete
  await pool.query(`UPDATE submissions SET linked_event_id = NULL, status = 'pending' WHERE linked_event_id = $1`, [req.params.id]);
  await pool.query(`DELETE FROM events WHERE id = $1`, [req.params.id]);
  res.redirect('/admin/events');
}));

// Bulk-remove tentative events whose date has passed (old placeholders that
// were never confirmed). Skips any event with an entry form. Submissions that
// were linked to a removed event are kept, just unlinked.
router.post('/events/remove-past-tentative', asyncHandler(async (req, res) => {
  const client = await pool.connect();
  let removed = 0;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT e.id FROM events e
       WHERE e.status = 'tentative' AND e.date_start < CURRENT_DATE
         AND NOT EXISTS (SELECT 1 FROM event_forms f WHERE f.event_id = e.id)`
    );
    const ids = rows.map(r => r.id);
    if (ids.length) {
      await client.query(`UPDATE submissions SET linked_event_id = NULL WHERE linked_event_id = ANY($1::int[])`, [ids]);
      const del = await client.query(`DELETE FROM events WHERE id = ANY($1::int[])`, [ids]);
      removed = del.rowCount;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  res.redirect(`/admin/events?removed=${removed}`);
}));

router.post('/events/:id/add-update', asyncHandler(async (req, res) => {
  if (req.body.message && req.body.message.trim()) {
    await pool.query(
      `INSERT INTO event_updates (event_id, message) VALUES ($1, $2)`,
      [req.params.id, req.body.message.trim()]
    );
  }
  res.redirect(`/admin/events/${req.params.id}/edit`);
}));

// ---------- Scorecard import (photo -> structured JSON via Claude vision) ----------
// Works for clubs (the default card for the course) and events (an optional
// override for that event only). `kind` is 'clubs' or 'events'.
const SCORECARD_TABLE = { clubs: 'clubs', events: 'events', courses: 'club_courses' };

async function loadScorecardTarget(kind, id) {
  if (kind === 'courses') {
    const { rows } = await pool.query(
      `SELECT cc.id, cc.name, c.name AS club_name FROM club_courses cc JOIN clubs c ON c.id = cc.club_id WHERE cc.id = $1`, [id]
    );
    if (!rows.length) return null;
    return {
      title: `${rows[0].name} at ${rows[0].club_name}`,
      subtitle: 'Course scorecard: shown on this course\'s page and on events played on it.',
      backUrl: `/admin/courses/${id}/edit`,
      importUrl: `/admin/courses/${id}/scorecard-import`,
      saveUrl: `/admin/courses/${id}/scorecard-import/save`,
      saveLabel: 'Save to course'
    };
  }
  if (kind === 'clubs') {
    const { rows } = await pool.query(`SELECT id, name FROM clubs WHERE id = $1`, [id]);
    if (!rows.length) return null;
    return {
      title: rows[0].name,
      subtitle: 'Club scorecard — used by all events at this club unless an event overrides it.',
      backUrl: `/admin/clubs/${id}/edit`,
      importUrl: `/admin/clubs/${id}/scorecard-import`,
      saveUrl: `/admin/clubs/${id}/scorecard-import/save`,
      saveLabel: 'Save to club'
    };
  }
  const { rows } = await pool.query(`SELECT id, title FROM events WHERE id = $1`, [id]);
  if (!rows.length) return null;
  return {
    title: rows[0].title,
    subtitle: 'Event override — only use this if the event plays a different course or layout from the club card.',
    backUrl: `/admin/events/${id}/edit`,
    importUrl: `/admin/events/${id}/scorecard-import`,
    saveUrl: `/admin/events/${id}/scorecard-import/save`,
    saveLabel: 'Save as event override'
  };
}

['clubs', 'events', 'courses'].forEach(kind => {
  router.get(`/${kind}/:id/scorecard-import`, asyncHandler(async (req, res) => {
    const target = await loadScorecardTarget(kind, req.params.id);
    if (!target) return res.status(404).send('Not found');
    res.render('admin/scorecard-import', { target, error: null });
  }));

  router.post(`/${kind}/:id/scorecard-import`, upload.single('scorecard_image'), asyncHandler(async (req, res) => {
    const target = await loadScorecardTarget(kind, req.params.id);
    if (!target) return res.status(404).send('Not found');
    if (!req.file) return res.render('admin/scorecard-import', { target, error: 'Choose an image first.' });

    try {
      const { rawText, parsed, parseError, warning } = await extractScorecardFromImage(req.file.buffer, req.file.mimetype);
      res.render('admin/scorecard-review', {
        target, rawText, parsed, parseError, warning: warning || null,
        holeCount: Array.isArray(parsed) ? parsed.length : 0
      });
    } catch (err) {
      res.render('admin/scorecard-import', { target, error: err.message });
    }
  }));

  router.post(`/${kind}/:id/scorecard-import/save`, asyncHandler(async (req, res) => {
    const card = parseJsonField(req.body.scorecard_json);
    if (isScorecard(card)) {
      const { par, yardage } = deriveTotals(card);
      await pool.query(
        `UPDATE ${SCORECARD_TABLE[kind]} SET scorecard = $1, par = COALESCE($2, par), yardage = COALESCE($3, yardage) WHERE id = $4`,
        [JSON.stringify(card), par, yardage, req.params.id]
      );
    }
    res.redirect(`/admin/${kind}/${req.params.id}/edit?saved=1`);
  }));
});

// ---------- Additional courses at a venue ----------
async function saveCourseFromForm(b) {
  const card = parseJsonField(b.scorecard);
  const valid = card && !card.__parse_error && isScorecard(card) ? card : null;
  const totals = deriveTotals(valid);
  const holes = [9, 18, 27, 36].includes(Number(b.holes)) ? Number(b.holes) : (valid && [9, 18].includes(valid.length) ? valid.length : null);
  return {
    name: (b.name || '').trim(),
    slug: slugifyCourse(b.slug || b.name),
    holes,
    par: Number.isInteger(Number(b.par)) && b.par !== '' ? Number(b.par) : totals.par,
    yardage: Number.isInteger(Number(b.yardage)) && b.yardage !== '' ? Number(b.yardage) : totals.yardage,
    scorecard: valid,
    keepCard: !!(card && card.__parse_error),          // malformed JSON: leave the saved card alone
    description: (b.description || '').trim() || null,
    sort_order: Number.isInteger(Number(b.sort_order)) && b.sort_order !== '' ? Number(b.sort_order) : 0
  };
}

router.get('/clubs/:id/courses/new', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`SELECT id, name, slug FROM clubs WHERE id = $1`, [req.params.id]);
  if (!rows.length) return res.status(404).send('Club not found');
  res.render('admin/course-form', { club: rows[0], course: {}, isNew: true, error: null });
}));

router.post('/clubs/:id/courses', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`SELECT id, name, slug FROM clubs WHERE id = $1`, [req.params.id]);
  if (!rows.length) return res.status(404).send('Club not found');
  const c = await saveCourseFromForm(req.body);
  if (!c.name || !c.slug) return res.render('admin/course-form', { club: rows[0], course: req.body, isNew: true, error: 'Give the course a name.' });
  try {
    const { rows: ins } = await pool.query(
      `INSERT INTO club_courses (club_id, name, slug, holes, par, yardage, scorecard, description, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [rows[0].id, c.name, c.slug, c.holes, c.par, c.yardage, JSON.stringify(c.scorecard), c.description, c.sort_order]
    );
    res.redirect(`/admin/courses/${ins[0].id}/edit?saved=1`);
  } catch (err) {
    if (err.code === '23505') return res.render('admin/course-form', { club: rows[0], course: req.body, isNew: true, error: `This club already has a course with the web address "${c.slug}". Choose a different name or slug.` });
    throw err;
  }
}));

async function loadCourse(id) {
  const { rows } = await pool.query(
    `SELECT cc.*, c.name AS club_name, c.slug AS club_slug FROM club_courses cc JOIN clubs c ON c.id = cc.club_id WHERE cc.id = $1`, [id]
  );
  return rows[0] || null;
}

router.get('/courses/:id/edit', asyncHandler(async (req, res) => {
  const course = await loadCourse(req.params.id);
  if (!course) return res.status(404).send('Course not found');
  res.render('admin/course-form', {
    club: { id: course.club_id, name: course.club_name, slug: course.club_slug }, course, isNew: false, error: null, saved: !!req.query.saved,
    photos: await loadPhotos(course.club_id, course.id), photoFlash: photoFlash(req.query)
  });
}));

router.post('/courses/:id/update', asyncHandler(async (req, res) => {
  const existing = await loadCourse(req.params.id);
  if (!existing) return res.status(404).send('Course not found');
  const club = { id: existing.club_id, name: existing.club_name, slug: existing.club_slug };
  const c = await saveCourseFromForm(req.body);
  if (!c.name || !c.slug) return res.render('admin/course-form', { club, course: { ...existing, ...req.body }, isNew: false, error: 'Give the course a name.' });
  try {
    await pool.query(
      `UPDATE club_courses SET name = $1, slug = $2, holes = $3, par = $4, yardage = $5,
              scorecard = CASE WHEN $10 THEN scorecard ELSE $6::jsonb END,
              description = $7, sort_order = $8, updated_at = now()
       WHERE id = $9`,
      [c.name, c.slug, c.holes, c.par, c.yardage, JSON.stringify(c.scorecard), c.description, c.sort_order, existing.id, c.keepCard]
    );
  } catch (err) {
    if (err.code === '23505') return res.render('admin/course-form', { club, course: { ...existing, ...req.body }, isNew: false, error: `This club already has a course with the web address "${c.slug}".` });
    throw err;
  }
  res.redirect(`/admin/courses/${existing.id}/edit?saved=1`);
}));

router.post('/courses/:id/delete', asyncHandler(async (req, res) => {
  const existing = await loadCourse(req.params.id);
  if (!existing) return res.status(404).send('Course not found');
  // Events on this course fall back to the club's main course (ON DELETE SET NULL)
  await pool.query(`DELETE FROM club_courses WHERE id = $1`, [existing.id]);
  res.redirect(`/admin/clubs/${existing.club_id}/edit`);
}));

// ---------- Course photos ----------
// Extra photos per course (course_id NULL = the club's main course), picked
// from when making the Club spotlight card. Only JPEG, PNG and WebP are kept,
// judged by the file's own first bytes rather than the name or the browser's
// say-so, so nothing like an SVG (which can carry script) is ever stored.
const photoUpload = upload.array('photos', 10);

function sniffImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

// Where to go back to: the course page, or the club page for its main course
function photosBack(clubId, courseId, flash) {
  const base = courseId ? `/admin/courses/${courseId}/edit` : `/admin/clubs/${clubId}/edit`;
  return `${base}?${flash}#photos`;
}

async function loadPhotos(clubId, courseId) {
  const { rows } = await pool.query(
    `SELECT id, caption, course_id, created_at FROM club_photos
     WHERE club_id = $1 AND course_id IS NOT DISTINCT FROM $2::int
     ORDER BY created_at, id`,
    [clubId, courseId || null]
  );
  return rows;
}

function photoFlash(q) {
  return { added: Number(q.added) || 0, skipped: Number(q.skipped) || 0, removed: q.photo === 'removed' };
}

router.post('/clubs/:id/photos', (req, res, next) => {
  photoUpload(req, res, err => {
    if (!err) return next();
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'A photo is over 10 MB.' : 'The upload failed.';
    res.status(400).send(`${msg} <a href="javascript:history.back()">Go back</a>`);
  });
}, asyncHandler(async (req, res) => {
  const clubId = Number(req.params.id) || 0;
  const { rows: club } = await pool.query(`SELECT id FROM clubs WHERE id = $1`, [clubId]);
  if (!club.length) return res.status(404).send('Club not found');

  // A course only counts if it belongs to this club
  let courseId = Number(req.body.course_id) || null;
  if (courseId) {
    const { rows } = await pool.query(`SELECT 1 FROM club_courses WHERE id = $1 AND club_id = $2`, [courseId, clubId]);
    if (!rows.length) courseId = null;
  }

  const caption = String(req.body.caption || '').trim().slice(0, 120) || null;
  let added = 0, skipped = 0;
  for (const f of req.files || []) {
    const type = sniffImageType(f.buffer);
    if (!type) { skipped++; continue; }
    await pool.query(
      `INSERT INTO club_photos (club_id, course_id, caption, image, image_type) VALUES ($1, $2, $3, $4, $5)`,
      [clubId, courseId, caption, f.buffer, type]
    );
    added++;
  }
  res.redirect(photosBack(clubId, courseId, `added=${added}&skipped=${skipped}`));
}));

router.post('/photos/:id/delete', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `DELETE FROM club_photos WHERE id = $1 RETURNING club_id, course_id`,
    [Number(req.params.id) || 0]
  );
  if (!rows.length) return res.redirect('/admin/clubs');
  res.redirect(photosBack(rows[0].club_id, rows[0].course_id, 'photo=removed'));
}));

// A stored photo, from our own address so cards can be saved as PNG
router.get('/photos/:id/image', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT image, image_type FROM club_photos WHERE id = $1`,
    [Number(req.params.id) || 0]
  );
  if (!rows.length) return res.status(404).send('No photo');
  res.set('Content-Type', rows[0].image_type);
  res.set('Cache-Control', 'private, max-age=600');
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(rows[0].image);
}));

// ---------- Clubs ----------
router.get('/clubs', asyncHandler(async (req, res) => {
  const { rows: clubs } = await pool.query(
    `SELECT id, name, slug, region, archived_at, archived_reason FROM clubs
     ORDER BY (archived_at IS NOT NULL), name`
  );
  res.render('admin/clubs-list', { clubs });
}));

router.get('/clubs/new', (req, res) => {
  res.render('admin/club-form', { club: {}, courses: [], isNew: true, deleteBlocked: null });
});

const clubImageUpload = upload.fields([
  { name: 'logo_image', maxCount: 1 },
  { name: 'course_photo', maxCount: 1 }
]);

router.post('/clubs', clubImageUpload, asyncHandler(async (req, res) => {
  const b = req.body;
  const slug = b.slug ? slugify(b.slug) : slugify(b.name);

  let lat = b.lat || null;
  let lng = b.lng || null;
  if (!lat && !lng && b.address) {
    const geo = await geocodeAddress(b.address);
    if (geo) { lat = geo.lat; lng = geo.lng; }
  }

  const { rows } = await pool.query(
    `INSERT INTO clubs (name, slug, address, region, lat, lng, website, contact_email, junior_membership_contact, logo_url, description, course_image_url, facebook_url, instagram_url, x_url)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [
      b.name, slug, b.address || null, b.region || null, lat, lng,
      b.website || null, b.contact_email || null, b.junior_membership_contact || null,
      b.logo_url || null, b.description || null, b.course_image_url || null,
      b.facebook_url || null, b.instagram_url || null, b.x_url || null
    ]
  );

  await saveClubImages(rows[0].id, req.files);
  await saveClubScorecard(rows[0].id, b);
  await pool.query(`UPDATE clubs SET county = $1, holes = $2, main_course_name = $3, opens_url = $5, juniors_url = $6 WHERE id = $4`,
    [COUNTY_NAMES.includes(b.county) ? b.county : null, [9, 18, 27, 36].includes(Number(b.holes)) ? Number(b.holes) : null,
     (b.main_course_name || '').trim() || null, rows[0].id, linkOrNull(b.opens_url), linkOrNull(b.juniors_url)]);
  res.redirect(`/admin/clubs/${rows[0].id}/edit`);
}));

router.get('/clubs/:id/edit', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name, slug, address, region, lat, lng, website, contact_email,
            junior_membership_contact, logo_url, description, course_image_url,
            facebook_url, instagram_url, x_url, scorecard, par, yardage, archived_at, archived_reason, county, holes, main_course_name, opens_url, juniors_url,
            (logo_image IS NOT NULL) AS has_logo_image,
            (course_photo_image IS NOT NULL) AS has_course_photo_image
     FROM clubs WHERE id = $1`,
    [req.params.id]
  );
  if (!rows.length) return res.status(404).send('Club not found');
  const { rows: courseRows } = await pool.query(
    `SELECT id, name, slug, holes, par, yardage, scorecard FROM club_courses WHERE club_id = $1 ORDER BY sort_order, name`, [req.params.id]
  );
  const courses = courseRows.map(c => ({ id: c.id, name: c.name, slug: c.slug, ...courseFigures(c) }));
  res.render('admin/club-form', {
    club: rows[0], courses, isNew: false, deleteBlocked: req.query.delete_blocked || null,
    photos: await loadPhotos(rows[0].id, null), photoFlash: photoFlash(req.query)
  });
}));

router.post('/clubs/:id/update', clubImageUpload, asyncHandler(async (req, res) => {
  const b = req.body;
  const slug = slugify(b.slug);

  let lat = b.lat || null;
  let lng = b.lng || null;
  if (!lat && !lng && b.address) {
    const geo = await geocodeAddress(b.address);
    if (geo) { lat = geo.lat; lng = geo.lng; }
  }

  await pool.query(
    `UPDATE clubs SET name=$1, slug=$2, address=$3, region=$4, lat=$5, lng=$6, website=$7,
      contact_email=$8, junior_membership_contact=$9, logo_url=$10, description=$11, course_image_url=$12,
      facebook_url=$13, instagram_url=$14, x_url=$15
     WHERE id = $16`,
    [
      b.name, slug, b.address || null, b.region || null, lat, lng,
      b.website || null, b.contact_email || null, b.junior_membership_contact || null,
      b.logo_url || null, b.description || null, b.course_image_url || null,
      b.facebook_url || null, b.instagram_url || null, b.x_url || null,
      req.params.id
    ]
  );

  await saveClubImages(req.params.id, req.files);
  await saveClubScorecard(req.params.id, b);
  await pool.query(`UPDATE clubs SET county = $1, holes = $2, main_course_name = $3, opens_url = $5, juniors_url = $6 WHERE id = $4`,
    [COUNTY_NAMES.includes(b.county) ? b.county : null, [9, 18, 27, 36].includes(Number(b.holes)) ? Number(b.holes) : null,
     (b.main_course_name || '').trim() || null, req.params.id, linkOrNull(b.opens_url), linkOrNull(b.juniors_url)]);

  if (b.remove_logo_image === 'on') {
    await pool.query(`UPDATE clubs SET logo_image = NULL, logo_image_type = NULL WHERE id = $1`, [req.params.id]);
  }
  if (b.remove_course_photo === 'on') {
    await pool.query(`UPDATE clubs SET course_photo_image = NULL, course_photo_image_type = NULL WHERE id = $1`, [req.params.id]);
  }

  res.redirect(`/admin/clubs/${req.params.id}/edit?saved=1`);
}));

// Saves the club scorecard textarea plus par/yardage. Par and yardage are
// worked out from the card when left blank.
async function saveClubScorecard(clubId, b) {
  const card = parseJsonField(b.scorecard);
  // Malformed JSON: leave the saved card alone rather than wiping it
  if (card && card.__parse_error) return;
  const valid = isScorecard(card) ? card : null;
  const totals = deriveTotals(valid);
  await pool.query(
    `UPDATE clubs SET scorecard = $1, par = $2, yardage = $3 WHERE id = $4`,
    [JSON.stringify(valid), b.par || totals.par, b.yardage || totals.yardage, clubId]
  );
}

// Saves any uploaded logo/course-photo files for a club. Only touches a
// column if a new file was actually provided, so an update without a new
// upload never wipes out a previously-saved image.
async function saveClubImages(clubId, files) {
  if (files && files.logo_image && files.logo_image[0]) {
    const f = files.logo_image[0];
    await pool.query(`UPDATE clubs SET logo_image = $1, logo_image_type = $2 WHERE id = $3`, [f.buffer, f.mimetype, clubId]);
  }
  if (files && files.course_photo && files.course_photo[0]) {
    const f = files.course_photo[0];
    await pool.query(`UPDATE clubs SET course_photo_image = $1, course_photo_image_type = $2 WHERE id = $3`, [f.buffer, f.mimetype, clubId]);
  }
}

// Remove = archive. Hidden from the public site, portal sign-up and
// enrichment; kept so past events still resolve and scripts don't re-add it.
router.post('/clubs/:id/archive', asyncHandler(async (req, res) => {
  const reason = (req.body.reason || '').trim() || null;
  await pool.query(`UPDATE clubs SET archived_at = now(), archived_reason = $1 WHERE id = $2`, [reason, req.params.id]);
  await pool.query(
    `UPDATE club_suggestions SET status = 'rejected', reviewed_at = now() WHERE club_id = $1 AND status = 'pending'`,
    [req.params.id]
  );
  res.redirect(req.body.back === 'suggestions' ? '/admin/club-suggestions?removed=1' : `/admin/clubs/${req.params.id}/edit`);
}));

router.post('/clubs/:id/restore', asyncHandler(async (req, res) => {
  await pool.query(`UPDATE clubs SET archived_at = NULL, archived_reason = NULL WHERE id = $1`, [req.params.id]);
  res.redirect(`/admin/clubs/${req.params.id}/edit`);
}));

// Hard delete only for clubs nothing refers to (e.g. added by mistake).
router.post('/clubs/:id/delete', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT (SELECT COUNT(*) FROM events WHERE club_id = $1)::int AS events,
            (SELECT COUNT(*) FROM club_users WHERE club_id = $1)::int AS accounts`,
    [req.params.id]
  );
  if (rows[0].events || rows[0].accounts) {
    return res.redirect(`/admin/clubs/${req.params.id}/edit?delete_blocked=${rows[0].events}-${rows[0].accounts}`);
  }
  await pool.query(`DELETE FROM clubs WHERE id = $1`, [req.params.id]);
  res.redirect('/admin/clubs');
}));

// ---------- Club suggestions (from scripts/enrich-clubs.js) ----------
const SUGGESTION_FIELDS = ['county', 'holes', 'address', 'website', 'opens_url', 'juniors_url', 'contact_email', 'facebook_url', 'instagram_url', 'x_url',
  'description', 'par', 'yardage', 'scorecard', 'logo_url'];

router.get('/club-suggestions', asyncHandler(async (req, res) => {
  const { rows: suggestions } = await pool.query(
    `SELECT s.*, c.name AS club_name, c.slug AS club_slug,
            c.address, c.website, c.contact_email, c.facebook_url, c.instagram_url, c.x_url,
            c.description, c.par, c.yardage, c.scorecard, c.logo_url, c.county, c.holes, c.opens_url, c.juniors_url
     FROM club_suggestions s JOIN clubs c ON c.id = s.club_id
     WHERE s.status = 'pending' AND c.archived_at IS NULL
     ORDER BY c.name`
  );
  const { rows: counts } = await pool.query(
    `SELECT status, COUNT(*)::int AS n FROM club_suggestions GROUP BY status`
  );
  res.render('admin/club-suggestions', {
    suggestions, fields: SUGGESTION_FIELDS,
    counts: Object.fromEntries(counts.map(r => [r.status, r.n])),
    applied: req.query.applied || null,
    bulk: req.query.bulk || null,
    removed: req.query.removed || null,
    importResult: req.query.import || null,
    importChanged: req.query.changed || 0,
    importProblems: req.query.import === 'ok' ? (req.session.importProblems || []) : [],
    applyProblems: req.query.applied ? (req.session.applyProblems || []) : []
  });
  if (req.session) { delete req.session.importProblems; delete req.session.applyProblems; }
}));

// ---- Spreadsheet round trip: export, fill gaps in Excel, import back ----
// Export shows the proposed value where one is pending, otherwise the live
// value. Import turns any cell that differs from the live club into (or onto)
// a pending suggestion, so edits still go through the normal review/apply.
const CSV_FIELDS = ['county', 'holes', 'address', 'website', 'opens_url', 'juniors_url', 'contact_email', 'facebook_url', 'instagram_url', 'x_url',
  'description', 'par', 'yardage', 'logo_url', 'scorecard'];
const WELSH_POSTCODE_AREAS = ['CF', 'NP', 'SA', 'LD', 'SY', 'LL', 'CH'];

function csvValue(field, v) {
  if (v == null) return '';
  return field === 'scorecard' ? JSON.stringify(v) : v;
}

router.get('/club-suggestions/export.csv', asyncHandler(async (req, res) => {
  const region = ['North', 'Mid', 'South'].includes(req.query.region) ? req.query.region : null;
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.slug, c.region, ${CSV_FIELDS.map(f => 'c.' + f).join(', ')},
            s.data AS proposed, s.warnings
     FROM clubs c
     LEFT JOIN LATERAL (
       SELECT data, warnings FROM club_suggestions
       WHERE club_id = c.id AND status = 'pending' ORDER BY created_at DESC LIMIT 1
     ) s ON true
     WHERE ($1::text IS NULL OR c.region = $1) AND c.archived_at IS NULL
     ORDER BY c.region, c.name`,
    [region]
  );

  const header = ['id', 'name', 'region', ...CSV_FIELDS, 'status', 'warnings (read only)'];
  const lines = [header];
  rows.forEach(r => {
    const p = r.proposed || {};
    const values = CSV_FIELDS.map(f => csvValue(f, p[f] != null ? p[f] : r[f]));
    const status = r.proposed ? 'pending review' : (CSV_FIELDS.some(f => r[f] == null) ? 'has gaps' : 'complete');
    lines.push([r.id, r.name, r.region, ...values, status, (r.warnings || []).join(' | ')]);
  });

  const stamp = new Date().toISOString().slice(0, 10);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="clubs-${(region || 'all').toLowerCase()}-${stamp}.csv"`);
  res.send(toCsv(lines));
}));

router.post('/club-suggestions/import', upload.single('csv'), asyncHandler(async (req, res) => {
  if (!req.file) return res.redirect('/admin/club-suggestions?import=nofile');
  const table = parseCsv(decodeUpload(req.file.buffer));
  const header = (table.shift() || []).map(h => h.trim());
  const col = name => header.indexOf(name);
  if (col('id') < 0) return res.redirect('/admin/club-suggestions?import=badfile');

  let changedClubs = 0;
  const problems = [];

  for (const cells of table) {
    const id = Number(cells[col('id')]);
    if (!id) continue;
    const { rows: clubRows } = await pool.query(`SELECT * FROM clubs WHERE id = $1`, [id]);
    if (!clubRows.length) { problems.push(`Row id ${id}: club not found`); continue; }
    const club = clubRows[0];
    const label = club.name;

    const edits = {};
    for (const f of CSV_FIELDS) {
      const i = col(f);
      if (i < 0) continue;
      const raw = (cells[i] || '').trim();
      if (raw === '') continue; // blank cells never clear data

      let value = raw;
      if (f === 'holes' && ![9, 18, 27, 36].includes(Number(raw))) { problems.push(`${label}: holes "${raw}" should be 9, 18, 27 or 36`); continue; }
      if (f === 'par' || f === 'yardage' || f === 'holes') {
        value = Number(raw.replace(/,/g, ''));
        if (!Number.isInteger(value)) { problems.push(`${label}: ${f} "${raw}" is not a whole number`); continue; }
      } else if (f === 'scorecard') {
        try { value = JSON.parse(raw); } catch (e) { problems.push(`${label}: scorecard is not valid JSON`); continue; }
        if (!isScorecard(value)) { problems.push(`${label}: scorecard must be a list of holes`); continue; }
      } else if (/_url$|^website$/.test(f) && !/^https?:\/\//i.test(raw)) {
        problems.push(`${label}: ${f} should start with http:// or https://`); continue;
      } else if (f === 'county') {
        value = COUNTY_NAMES.find(n => n.toLowerCase() === raw.toLowerCase());
        if (!value) { problems.push(`${label}: county "${raw}" must be one of ${COUNTY_NAMES.join(', ')}`); continue; }
      }

      if (JSON.stringify(value) !== JSON.stringify(club[f])) edits[f] = value;
    }
    if (!Object.keys(edits).length) continue;

    const { rows: pending } = await pool.query(
      `SELECT * FROM club_suggestions WHERE club_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1`, [id]
    );
    const prev = pending[0];
    const data = { ...(prev ? prev.data : {}), ...edits };
    const sources = { ...(prev && prev.sources ? prev.sources : {}) };
    Object.keys(edits).forEach(f => {
      if (!prev || JSON.stringify(prev.data[f]) !== JSON.stringify(edits[f])) sources[f] = 'manual';
    });
    const warnings = (prev && prev.warnings ? prev.warnings : []).filter(w => !/^Edited in spreadsheet/.test(w));
    warnings.push(`Edited in spreadsheet import on ${new Date().toLocaleDateString('en-GB')}.`);

    if (edits.address && sources.address === 'manual') {
      const area = ((edits.address.match(/\b([A-Z]{1,2})[0-9][A-Z0-9]?\s*[0-9][A-Z]{2}\b/i) || [])[1] || '').toUpperCase();
      if (!area) warnings.push('Edited address has no recognisable postcode.');
      else if (!WELSH_POSTCODE_AREAS.includes(area)) warnings.push(`Edited address postcode area ${area} is outside Wales.`);
      const geo = await geocodeAddress(edits.address);
      if (geo) { data.lat = geo.lat; data.lng = geo.lng; }
      else { delete data.lat; delete data.lng; warnings.push('Edited address did not geocode; check the postcode.'); }
    }

    if (prev) {
      await pool.query(`UPDATE club_suggestions SET data = $1, sources = $2, warnings = $3 WHERE id = $4`,
        [JSON.stringify(data), JSON.stringify(sources), JSON.stringify(warnings), prev.id]);
    } else {
      await pool.query(`INSERT INTO club_suggestions (club_id, data, sources, warnings) VALUES ($1, $2, $3, $4)`,
        [id, JSON.stringify(data), JSON.stringify(sources), JSON.stringify(warnings)]);
    }
    changedClubs++;
  }

  req.session.importProblems = problems.slice(0, 50);
  res.redirect(`/admin/club-suggestions?import=ok&changed=${changedClubs}&problems=${problems.length}`);
}));

// Applies one suggestion: `chosen` are the ticked field names; `submitted(f)`
// returns the (possibly edited) box value, or undefined to use the stored
// suggestion. Shared by the per-club Apply button and "Apply all ticked".
async function applySuggestion(s, chosen, submitted) {
  chosen = chosen.filter(f => SUGGESTION_FIELDS.includes(f));
  const problems = [];
  const values = {};
  for (const f of chosen) {
    const sub = submitted(f);
    const raw = sub !== undefined && sub !== null ? String(sub).trim() : null;
    if (raw === null) { if (s.data[f] != null) values[f] = s.data[f]; continue; }
    if (raw === '') { problems.push(`${f}: empty, skipped`); continue; }
    if (f === 'holes' && ![9, 18, 27, 36].includes(Number(raw))) { problems.push('holes should be 9, 18, 27 or 36'); continue; }
    if (f === 'par' || f === 'yardage' || f === 'holes') {
      const n = Number(raw.replace(/,/g, ''));
      if (!Number.isInteger(n)) { problems.push(`${f} "${raw}" is not a whole number`); continue; }
      values[f] = n;
    } else if (f === 'scorecard') {
      let card;
      try { card = JSON.parse(raw); } catch (e) { problems.push('scorecard is not valid JSON'); continue; }
      if (!isScorecard(card)) { problems.push('scorecard must be a list of holes'); continue; }
      values[f] = card;
    } else if (/_url$|^website$/.test(f) && !/^https?:\/\//i.test(raw)) {
      problems.push(`${f} should start with http:// or https://`); continue;
    } else if (f === 'county') {
      const match = COUNTY_NAMES.find(n => n.toLowerCase() === raw.toLowerCase());
      if (!match) { problems.push(`county must be one of ${COUNTY_NAMES.join(', ')}`); continue; }
      values[f] = match;
    } else if (f === 'contact_email' && !raw.includes('@')) {
      problems.push('email looks invalid'); continue;
    } else {
      values[f] = raw;
    }
  }

  const sets = [];
  const vals = [];
  const add = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };
  for (const [f, v] of Object.entries(values)) add(f, f === 'scorecard' ? JSON.stringify(v) : v);

  // Coordinates: reuse the researched ones if the address is unchanged, otherwise geocode
  if (values.address) {
    let lat = null, lng = null;
    if (values.address === s.data.address && s.data.lat != null) { lat = s.data.lat; lng = s.data.lng; }
    else {
      const geo = await geocodeAddress(values.address);
      if (geo) { lat = geo.lat; lng = geo.lng; } else problems.push('address saved but did not geocode; check the postcode');
    }
    if (lat != null) { add('lat', lat); add('lng', lng); }
  }
  // Fill par/yardage from an accepted scorecard if the club has none
  if (values.scorecard) {
    const t = deriveTotals(values.scorecard);
    if (values.par == null && t.par) sets.push(`par = COALESCE(par, ${Number(t.par)})`);
    if (values.yardage == null && t.yardage) sets.push(`yardage = COALESCE(yardage, ${Number(t.yardage)})`);
  }

  if (sets.length) {
    vals.push(s.club_id);
    await pool.query(`UPDATE clubs SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
  }
  await pool.query(`UPDATE club_suggestions SET status = 'accepted', reviewed_at = now() WHERE id = $1`, [s.id]);
  return { count: Object.keys(values).length, problems };
}

router.post('/club-suggestions/:id/apply', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`SELECT * FROM club_suggestions WHERE id = $1`, [req.params.id]);
  if (!rows.length) return res.status(404).send('Suggestion not found');
  const chosen = [].concat(req.body.fields || []);
  const { count, problems } = await applySuggestion(rows[0], chosen, f => req.body['value_' + f]);
  req.session.applyProblems = problems;
  res.redirect(`/admin/club-suggestions?applied=${count}`);
}));

// "Apply all ticked": the page sends one JSON payload of
// { suggestionId: { fields: [...], values: { field: editedValue } } }.
// Only edited values are sent; unedited ticked fields use the stored suggestion.
// Clubs with nothing ticked are left in the queue.
router.post('/club-suggestions/apply-all', asyncHandler(async (req, res) => {
  let payload = {};
  try { payload = JSON.parse(req.body.payload || '{}'); } catch (e) { payload = {}; }
  const ids = Object.keys(payload).map(Number).filter(Boolean);
  if (!ids.length) return res.redirect('/admin/club-suggestions?bulk=none');

  const { rows } = await pool.query(
    `SELECT s.*, c.name AS club_name FROM club_suggestions s JOIN clubs c ON c.id = s.club_id
     WHERE s.id = ANY($1) AND s.status = 'pending' ORDER BY s.id`,
    [ids]
  );
  let clubs = 0, fields = 0;
  const problems = [];
  for (const s of rows) {
    const item = payload[s.id] || {};
    const chosen = Array.isArray(item.fields) ? item.fields : [];
    if (!chosen.length) continue;
    const values = item.values && typeof item.values === 'object' ? item.values : {};
    const result = await applySuggestion(s, chosen, f => (Object.prototype.hasOwnProperty.call(values, f) ? values[f] : undefined));
    clubs++;
    fields += result.count;
    result.problems.forEach(p => problems.push(`${s.club_name}: ${p}`));
  }
  req.session.applyProblems = problems;
  res.redirect(`/admin/club-suggestions?bulk=${clubs}&applied=${fields}`);
}));

router.post('/club-suggestions/:id/reject', asyncHandler(async (req, res) => {
  await pool.query(`UPDATE club_suggestions SET status = 'rejected', reviewed_at = now() WHERE id = $1`, [req.params.id]);
  res.redirect('/admin/club-suggestions');
}));

// Pages to check by hand: booking-system pages (BRS etc.) the watcher can't
// read, plus pages it can load but finds nothing useful on (content drawn in
// by JavaScript, or listed in a PDF/image). A page is due until it's ticked,
// and comes back after the next weekly check.
// A ticked page stays hidden until the weekly check has run since the tick.
// Pages it can load come back only if their text changed since the tick;
// booking-system pages and sites that block it come back after every run,
// since there's no way to tell.
function dueState(r, lastRun) {
  if (!r.manual_checked_at) return { due: true, changed: false };
  const ticked = new Date(r.manual_checked_at).getTime();
  if (lastRun <= ticked) return { due: false, changed: false };
  const loadable = !isScriptedPage(r.url) && !(r.last_error && !/nothing readable/i.test(r.last_error));
  if (!loadable) return { due: true, changed: false };
  const fresh = r.checked_at && new Date(r.checked_at).getTime() > ticked;
  const changed = !!(fresh && r.page_hash && r.manual_hash && r.page_hash !== r.manual_hash);
  return { due: changed, changed };
}

async function manualCheckList() {
  const { rows } = await pool.query(
    `SELECT c.id AS club_id, c.name AS club_name, k.kind, k.url, w.manual_checked_at, w.manual_due_at, w.checked_at, w.page_hash, w.manual_hash,
            (w.lines IS NOT NULL AND CASE WHEN jsonb_typeof(w.lines) = 'array'
                                          THEN jsonb_array_length(w.lines) = 0 ELSE FALSE END) AS empty_page,
            w.last_error
     FROM clubs c
     CROSS JOIN LATERAL (VALUES ('opens', c.opens_url), ('juniors', c.juniors_url)) AS k(kind, url)
     LEFT JOIN page_watch w ON w.club_id = c.id AND w.kind = k.kind AND w.url = k.url
     WHERE c.archived_at IS NULL AND k.url IS NOT NULL
     ORDER BY w.manual_checked_at NULLS FIRST, c.name`
  );
  const { rows: run } = await pool.query(`SELECT MAX(checked_at) AS last_run FROM page_watch`);
  const lastRun = run[0].last_run ? new Date(run[0].last_run).getTime() : 0;
  return rows
    .filter(r => isScriptedPage(r.url) || r.empty_page || r.last_error)
    .map(r => ({
      ...r,
      reason: isScriptedPage(r.url) ? 'Booking system'
        : r.last_error ? (/HTTP 40[13]|blocked/i.test(r.last_error) ? 'Site blocks the checker'
          : /nothing readable this time/i.test(r.last_error) ? 'Nothing readable this week'
          : `Didn't load (${r.last_error})`)
        : 'Nothing readable',
      ...dueState(r, lastRun)
    }));
}

// ---------- Page changes (scripts/watch-club-pages.js) ----------
router.get('/page-changes', asyncHandler(async (req, res) => {
  const showSeen = req.query.show === 'all';
  const { rows: changes } = await pool.query(
    `SELECT pc.*, c.name AS club_name, c.slug AS club_slug
     FROM page_changes pc JOIN clubs c ON c.id = pc.club_id
     WHERE ${showSeen ? 'TRUE' : 'pc.seen_at IS NULL'}
     ORDER BY pc.detected_at DESC LIMIT 200`
  );
  const { rows: stats } = await pool.query(
    `SELECT COUNT(*)::int AS watched,
            COUNT(*) FILTER (WHERE last_error IS NOT NULL)::int AS failing,
            MAX(checked_at) AS last_run
     FROM page_watch`
  );
  const { rows: failing } = await pool.query(
    `SELECT w.kind, w.url, w.last_error, c.name AS club_name, c.id AS club_id
     FROM page_watch w JOIN clubs c ON c.id = w.club_id
     WHERE w.last_error IS NOT NULL ORDER BY c.name`
  );
  const manual = await manualCheckList();
  res.render('admin/page-changes', { changes, stats: stats[0], failing, showSeen, manual });
}));

router.post('/page-changes/:id/seen', asyncHandler(async (req, res) => {
  await pool.query(`UPDATE page_changes SET seen_at = now() WHERE id = $1`, [req.params.id]);
  res.redirect('/admin/page-changes');
}));

router.post('/page-changes/manual-check', asyncHandler(async (req, res) => {
  const kinds = req.body.kind === 'juniors' ? ['juniors'] : req.body.kind === 'opens' ? ['opens'] : [];
  const { rows } = await pool.query(`SELECT id, opens_url, juniors_url FROM clubs WHERE id = $1`, [req.body.club_id]);
  if (rows.length && kinds.length) {
    const url = kinds[0] === 'opens' ? rows[0].opens_url : rows[0].juniors_url;
    if (url) {
      await pool.query(
        `INSERT INTO page_watch (club_id, kind, url, manual_checked_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (club_id, kind) DO UPDATE SET url = EXCLUDED.url, manual_checked_at = now(), manual_due_at = NULL, manual_hash = page_watch.page_hash`,
        [rows[0].id, kinds[0], url]
      );
    }
  }
  res.redirect('/admin/page-changes#check-by-hand');
}));

router.post('/page-changes/manual-check-all', asyncHandler(async (req, res) => {
  const due = (await manualCheckList()).filter(r => r.due);
  for (const r of due) {
    await pool.query(
      `INSERT INTO page_watch (club_id, kind, url, manual_checked_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (club_id, kind) DO UPDATE SET url = EXCLUDED.url, manual_checked_at = now(), manual_due_at = NULL, manual_hash = page_watch.page_hash`,
      [r.club_id, r.kind, r.url]
    );
  }
  res.redirect('/admin/page-changes#check-by-hand');
}));

router.post('/page-changes/seen-all', asyncHandler(async (req, res) => {
  await pool.query(`UPDATE page_changes SET seen_at = now() WHERE seen_at IS NULL`);
  res.redirect('/admin/page-changes');
}));

// ---------- Social cards (lib/social.js) ----------
// Cards for Facebook, Instagram and X: a round-up of a week's or month's
// events, and a card for one event. Each card is an HTML page styled by
// public/css/cards.css; its "Download PNG" button saves the image.
const social = require('../lib/social');
const cardSize = s => (social.SIZES[s] ? s : 'square');
const cardTag = t => (social.TAGS[t] !== undefined ? t : 'new');

router.get('/social', asyncHandler(async (req, res) => {
  const period = social.resolvePeriod(req.query);
  const events = await social.roundupEvents(pool, period);
  const { rows: upcoming } = await pool.query(
    `SELECT e.id, e.title, e.date_start, e.created_at, c.name AS club_name
     FROM events e JOIN clubs c ON c.id = e.club_id
     WHERE e.date_start >= CURRENT_DATE AND e.status != 'cancelled'
     ORDER BY e.date_start ASC, e.title ASC LIMIT 400`
  );
  const recent = [...upcoming].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 8);
  const tag = cardTag(req.query.tag);
  const event = req.query.event ? await social.cardEventById(pool, req.query.event) : null;
  const day = social.resolveDay(req.query);
  const dayEvents = await social.dayEvents(pool, day.date);
  const { rows: clubs } = await pool.query(
    `SELECT id, name FROM clubs WHERE archived_at IS NULL ORDER BY name`
  );
  const spot = req.query.club ? await social.spotlightClub(pool, req.query.club) : null;
  const spotPhotos = spot ? await social.spotlightPhotos(pool, spot.id) : [];
  const spotPhoto = spot ? await chosenPhoto(spot.id, req.query.photo) : null;
  const tip = social.tipByNumber(req.query.tip);
  const tours = await social.tourList(pool);
  const newList = await social.newEventsList(pool);
  // Ticked events: what was submitted, else everything added in the last 7 days
  const weekAgo = Date.now() - 7 * 86400000;
  const picked = req.query.picked
    ? [].concat(req.query.new || []).map(Number).filter(n => n > 0)
    : newList.filter(e => new Date(e.created_at).getTime() >= weekAgo).map(e => e.id);
  const newEvents = await social.newEventsByIds(pool, picked);
  const tour = req.query.tour ? await social.tourData(pool, req.query.tour) : null;
  // Club photos to choose from on the single event card and the Good luck card
  const eventPhotos = event ? await social.spotlightPhotos(pool, event.club_id) : [];
  const eventPhoto = event ? await chosenPhoto(event.club_id, req.query.eventphoto) : null;
  const goodPhotoClub = dayEvents.length === 1 ? dayEvents[0] : null;
  const goodPhotos = goodPhotoClub ? await social.spotlightPhotos(pool, goodPhotoClub.club_id) : [];
  const goodPhoto = goodPhotoClub ? await chosenGoodLuckPhoto(goodPhotoClub.club_id, req.query.gphoto) : null;

  res.render('admin/social', {
    PUBLIC_URL: social.PUBLIC_URL,
    eventPhotos, eventPhoto, goodPhotos, goodPhoto, goodPhotoClub,
    period, events, upcoming, recent, tag, event, day, dayEvents, clubs, spot, tip, tips: social.TIPS,
    newList, newPicked: new Set(newEvents.map(e => e.id)), newEvents: newEvents.length ? newEvents : null,
    newPages: newEvents.length ? Object.fromEntries(Object.keys(social.SIZES).map(k => [k, social.newEventsPages(newEvents, k)])) : null,
    newCaptions: newEvents.length ? social.newEventsCaptions(newEvents) : null,
    newHead: newEvents.length ? social.newEventsHead(newEvents) : null,
    tours, tour: tour && tour.events.length ? tour : null, tourPick: req.query.tour ? Number(req.query.tour) || 0 : 0,
    tourPages: tour && tour.events.length ? Object.fromEntries(Object.keys(social.SIZES).map(k => [k, social.tourPages(tour, k)])) : null,
    tourCaptions: tour && tour.events.length ? social.tourCaptions(tour) : null,
    tourHead: tour && tour.events.length ? social.tourHead(tour) : null,
    spotPhotos, spotPhoto,
    spotCaptions: spot ? social.spotlightCaptions(spot) : null,
    tipCaptions: social.tipCaptions(tip),
    goodLuckCaptions: dayEvents.length ? social.goodLuckCaptions(day, dayEvents) : null,
    today: social.londonToday(),
    sizes: social.SIZES, tags: social.TAGS, regions: social.REGIONS,
    pages: Object.fromEntries(Object.keys(social.SIZES).map(k => [k, social.roundupPages(events, k)])),
    roundupCaptions: events.length ? social.roundupCaptions(period, events) : null,
    eventCaptions: event ? social.eventCaptions(event, tag) : null,
    eventData: event ? social.eventCardData(event) : null
  });
}));

// The round-up card itself
router.get('/social/roundup', asyncHandler(async (req, res) => {
  const period = social.resolvePeriod(req.query);
  const events = await social.roundupEvents(pool, period);
  if (!events.length) return res.status(404).send('No events in this period');
  const size = cardSize(req.query.size);
  const card = social.roundupPage(events, size, req.query.page);
  const base = `period=${period.period}&start=${period.start}${period.region ? '&region=' + period.region : ''}`;
  res.render('admin/cards/roundup', {
    layout: false, period, card, size, sizes: social.SIZES, host: social.PUBLIC_HOST, embed: !!req.query.embed,
    selfUrl: (sz, pg) => `/admin/social/roundup?${base}&size=${sz}&page=${pg || 1}`,
    backUrl: `/admin/social?${base}`,
    fileName: `wales-junior-golf-${period.period}-${period.start}${period.region ? '-' + period.region.toLowerCase() : ''}-${size}-${card.page}.png`
  });
}));

// The new-events card itself: the ticked events on one card (same look as the round-up)
router.get('/social/new', asyncHandler(async (req, res) => {
  const events = await social.newEventsByIds(pool, req.query.ids ? String(req.query.ids).split(',') : []);
  if (!events.length) return res.status(404).send('No events chosen');
  const size = cardSize(req.query.size);
  const card = social.newEventsPage(events, size, req.query.page);
  const ids = events.map(e => e.id).join(',');
  res.render('admin/cards/roundup', {
    layout: false, period: social.newEventsHead(events), card, size, sizes: social.SIZES, host: social.PUBLIC_HOST, embed: !!req.query.embed,
    selfUrl: (sz, pg) => `/admin/social/new?ids=${ids}&size=${sz}&page=${pg || 1}`,
    backUrl: `/admin/social#new`,
    fileName: `new-events-${size}-${card.page}.png`
  });
}));

// The tour card itself: every upcoming event of one tour (same look as the round-up)
router.get('/social/tour/:id', asyncHandler(async (req, res) => {
  const tour = await social.tourData(pool, req.params.id);
  if (!tour || !tour.events.length) return res.status(404).send('No upcoming events for this tour');
  const size = cardSize(req.query.size);
  const card = social.tourPage(tour, size, req.query.page);
  const head = social.tourHead(tour);
  const px = social.tourHeadingPx(head.title, size);
  res.render('admin/cards/roundup', {
    layout: false, period: head, card, size, sizes: social.SIZES, host: social.PUBLIC_HOST, embed: !!req.query.embed,
    headStyle: px ? `--heading-size: ${px}px` : '',
    selfUrl: (sz, pg) => `/admin/social/tour/${tour.organiser.id}?size=${sz}&page=${pg || 1}`,
    backUrl: `/admin/social?tour=${tour.organiser.id}#tour`,
    fileName: `${tour.organiser.slug}-${size}-${card.page}.png`
  });
}));

// The single-event card itself
router.get('/social/event/:id', asyncHandler(async (req, res) => {
  const event = await social.cardEventById(pool, req.params.id);
  if (!event) return res.status(404).send('Event not found');
  const size = cardSize(req.query.size);
  const tag = cardTag(req.query.tag);
  const data = social.eventCardData(event);
  const photoId = await chosenPhoto(event.club_id, req.query.photo);
  const keep = photoId ? `&photo=${photoId}` : '';
  // Two halves side by side unless a value is too long for half the width
  const twoCols = data.details.length > 1 && data.details.every(d => d.value.length <= 16);
  const half = Math.ceil(data.details.length / 2);
  res.render('admin/cards/event', {
    event, data, size, tag, sizes: social.SIZES, host: social.PUBLIC_HOST, embed: !!req.query.embed,
    badge: social.TAGS[tag],
    columns: twoCols ? [data.details.slice(0, half), data.details.slice(half)] : [data.details],
    titleSize: social.titleSize(event.title),
    photoUrl: photoId ? `/admin/photos/${photoId}/image` : (event.has_photo ? `/admin/social/photo/${event.club_id}` : null),
    logoUrl: event.has_logo ? `/admin/social/logo/${event.club_id}` : null,
    selfUrl: sz => `/admin/social/event/${event.id}?size=${sz}&tag=${tag}${keep}`,
    backUrl: `/admin/social?event=${event.id}&tag=${tag}${keep.replace('photo=', 'eventphoto=')}#event`,
    fileName: `${event.slug}-${tag}${photoId ? '-photo-' + photoId : ''}-${size}.png`
  });
}));

// The event-day "Good luck" card itself
router.get('/social/goodluck', asyncHandler(async (req, res) => {
  const day = social.resolveDay(req.query);
  const events = await social.dayEvents(pool, day.date);
  if (!events.length) return res.status(404).send('No events on this day');
  const size = cardSize(req.query.size);
  const photo = events.length === 1 ? await chosenGoodLuckPhoto(events[0].club_id, req.query.photo) : null;
  const keep = photo ? `&photo=${photo}` : '';
  res.render('admin/cards/goodluck', {
    day, events, size, sizes: social.SIZES, host: social.PUBLIC_HOST, embed: !!req.query.embed,
    card: social.goodLuckCard(events, size, day.date, photo),
    selfUrl: sz => `/admin/social/goodluck?day=${day.date}&size=${sz}${keep}`,
    backUrl: `/admin/social?day=${day.date}${keep.replace('photo=', 'gphoto=')}#goodluck`,
    fileName: `wales-junior-golf-good-luck-${day.date}${photo ? '-photo-' + photo : ''}-${size}.png`
  });
}));

// The photo chosen for a spotlight card, only if it belongs to that club
async function chosenPhoto(clubId, photoId) {
  const id = Number(photoId) || 0;
  if (!id) return null;
  const { rows } = await pool.query(`SELECT id FROM club_photos WHERE id = $1 AND club_id = $2`, [id, clubId]);
  return rows.length ? id : null;
}

// For the Good luck card: a photo id from the club, 'main' for its usual photo, or null (the logo)
async function chosenGoodLuckPhoto(clubId, value) {
  if (value === 'main') return 'main';
  return chosenPhoto(clubId, value);
}

// The club spotlight card itself
router.get('/social/spotlight/:clubId', asyncHandler(async (req, res) => {
  const club = await social.spotlightClub(pool, req.params.clubId);
  if (!club) return res.status(404).send('Club not found');
  const size = cardSize(req.query.size);
  const photoId = await chosenPhoto(club.id, req.query.photo);
  const keep = photoId ? `&photo=${photoId}` : '';
  res.render('admin/cards/spotlight', {
    club, size, sizes: social.SIZES, host: social.PUBLIC_HOST, embed: !!req.query.embed,
    card: social.spotlightCard(club, size, photoId),
    selfUrl: sz => `/admin/social/spotlight/${club.id}?size=${sz}${keep}`,
    backUrl: `/admin/social?club=${club.id}${keep}#spotlight`,
    fileName: `club-spotlight-${club.slug}${photoId ? '-photo-' + photoId : ''}-${size}.png`
  });
}));

// The golf tip card itself
router.get('/social/tip/:n', asyncHandler(async (req, res) => {
  const tip = social.tipByNumber(req.params.n);
  const size = cardSize(req.query.size);
  res.render('admin/cards/tip', {
    size, sizes: social.SIZES, host: social.PUBLIC_HOST, embed: !!req.query.embed,
    card: social.tipCard(tip),
    selfUrl: sz => `/admin/social/tip/${tip.number}?size=${sz}`,
    backUrl: `/admin/social?tip=${tip.number}#tip`,
    fileName: `golf-tip-${tip.number}-${size}.png`
  });
}));

// A club's course photo, served from our own address for the event card
router.get('/social/photo/:clubId', asyncHandler(async (req, res) => {
  const photo = await social.clubPhoto(pool, req.params.clubId);
  if (!photo) return res.status(404).send('No photo');
  res.set('Content-Type', photo.type);
  res.set('Cache-Control', 'private, max-age=600');
  res.send(photo.data);
}));

// A club's logo, served from our own address for the Good luck card
router.get('/social/logo/:clubId', asyncHandler(async (req, res) => {
  const logo = await social.clubLogo(pool, req.params.clubId);
  if (!logo) return res.status(404).send('No logo');
  res.set('Content-Type', logo.type);
  res.set('Cache-Control', 'private, max-age=600');
  res.send(logo.data);
}));

// ---------- Follow list ----------
// Every club's Facebook, Instagram and X links, to follow from our own
// accounts by hand (the platforms don't allow automated following), with a
// tick per link so the work can be spread over several days.
const FOLLOW_PLATFORMS = { facebook: 'Facebook', instagram: 'Instagram', x: 'X' };

router.get('/follow-list', asyncHandler(async (req, res) => {
  const platform = FOLLOW_PLATFORMS[req.query.platform] ? req.query.platform : 'all';
  const show = req.query.show === 'all' ? 'all' : 'todo';
  const { rows: clubs } = await pool.query(
    `SELECT id, name, slug, region, county,
            facebook_url, instagram_url, x_url,
            facebook_followed_at, instagram_followed_at, x_followed_at
     FROM clubs
     WHERE archived_at IS NULL
       AND (facebook_url IS NOT NULL OR instagram_url IS NOT NULL OR x_url IS NOT NULL)
     ORDER BY region NULLS LAST, name`
  );
  const keys = platform === 'all' ? Object.keys(FOLLOW_PLATFORMS) : [platform];
  const totals = Object.fromEntries(Object.keys(FOLLOW_PLATFORMS).map(k => [k, {
    links: clubs.filter(c => c[k + '_url']).length,
    done: clubs.filter(c => c[k + '_url'] && c[k + '_followed_at']).length
  }]));
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const doneToday = clubs.reduce((n, c) => n + Object.keys(FOLLOW_PLATFORMS)
    .filter(k => c[k + '_followed_at'] && new Date(c[k + '_followed_at']) >= today).length, 0);
  // A club shows when it has a link still to follow (or always, with show=all)
  const list = clubs.filter(c => keys.some(k => c[k + '_url'] && (show === 'all' || !c[k + '_followed_at'])));
  res.render('admin/follow-list', { list, keys, platform, show, totals, doneToday, platforms: FOLLOW_PLATFORMS });
}));

// Tick or untick one link. Answers JSON for the page's script, or redirects
// back when posted without it.
router.post('/follow-list/:id/:platform', asyncHandler(async (req, res) => {
  const p = req.params.platform;
  if (!FOLLOW_PLATFORMS[p]) return res.status(400).send('Unknown platform');
  const done = req.body.done === '1';
  await pool.query(`UPDATE clubs SET ${p}_followed_at = ${done ? 'now()' : 'NULL'} WHERE id = $1`, [Number(req.params.id) || 0]);
  if (req.get('Accept') && req.get('Accept').includes('application/json')) return res.json({ ok: true, done });
  res.redirect(req.get('Referer') || '/admin/follow-list');
}));

// ---------- Submissions ----------
router.get('/submissions', asyncHandler(async (req, res) => {
  const { rows: submissions } = await pool.query(
    `SELECT s.*, e.title AS event_title, e.date_start AS event_date
     FROM submissions s LEFT JOIN events e ON e.id = s.linked_event_id
     ORDER BY s.created_at DESC LIMIT 100`
  );
  res.render('admin/submissions', { submissions, removed: req.query.removed === '1', deleted: req.query.deleted ? Number(req.query.deleted) : 0 });
}));

// Permanently delete rejected submissions (one, or all of them). Rows linked to
// an event are never touched.
router.post('/submissions/:id/delete', asyncHandler(async (req, res) => {
  await pool.query(
    `DELETE FROM submissions WHERE id = $1 AND status = 'rejected' AND linked_event_id IS NULL`,
    [Number(req.params.id) || 0]
  );
  res.redirect('/admin/submissions?deleted=1');
}));

router.post('/submissions/delete-rejected', asyncHandler(async (req, res) => {
  const { rowCount } = await pool.query(
    `DELETE FROM submissions WHERE status = 'rejected' AND linked_event_id IS NULL`
  );
  res.redirect('/admin/submissions?deleted=' + rowCount);
}));

// Delete the event made from a submission and put the submission back in the queue
router.post('/submissions/:id/remove-event', asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT linked_event_id FROM submissions WHERE id = $1 FOR UPDATE`, [req.params.id]);
    const eventId = rows[0] && rows[0].linked_event_id;
    if (eventId) {
      await client.query(`UPDATE submissions SET linked_event_id = NULL, status = 'pending' WHERE linked_event_id = $1`, [eventId]);
      await client.query(`DELETE FROM events WHERE id = $1`, [eventId]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  res.redirect('/admin/submissions?removed=1');
}));

router.post('/submissions/:id/status', asyncHandler(async (req, res) => {
  const status = req.body.status === 'approved' ? 'approved' : 'rejected';
  await pool.query(`UPDATE submissions SET status = $1 WHERE id = $2`, [status, req.params.id]);
  res.redirect('/admin/submissions');
}));

// ---------- Club accounts (portal sign-ups) ----------
router.get('/club-accounts', asyncHandler(async (req, res) => {
  const { rows: accounts } = await pool.query(
    `SELECT cu.*, c.name AS club_name FROM club_users cu
     JOIN clubs c ON c.id = cu.club_id
     ORDER BY (cu.status = 'pending') DESC, cu.created_at DESC`
  );
  res.render('admin/club-accounts', { accounts });
}));

router.post('/club-accounts/:id/status', asyncHandler(async (req, res) => {
  const status = req.body.status === 'approved' ? 'approved' : 'rejected';
  await pool.query(`UPDATE club_users SET status = $1 WHERE id = $2`, [status, req.params.id]);
  res.redirect('/admin/club-accounts');
}));

// ---------- Organisers (series / tours) ----------
router.get('/organisers', asyncHandler(async (req, res) => {
  const { rows: organisers } = await pool.query(
    `SELECT o.id, o.name, o.slug, o.website, COUNT(e.id)::int AS events
     FROM organisers o LEFT JOIN events e ON e.organiser_id = o.id
     GROUP BY o.id ORDER BY LOWER(o.name)`
  );
  res.render('admin/organisers-list', { organisers, saved: req.query.saved === '1', deleted: req.query.deleted === '1' });
}));

router.get('/organisers/new', (req, res) => {
  res.render('admin/organiser-form', { organiser: {}, events: [], isNew: true, error: null });
});

router.post('/organisers', asyncHandler(async (req, res) => {
  const b = req.body;
  const name = String(b.name || '').trim();
  const slug = slugify(String(b.slug || '').trim() || name);
  const organiser = { name, slug: b.slug || '', website: b.website || '', facebook_url: b.facebook_url || '', instagram_url: b.instagram_url || '', x_url: b.x_url || '', description: b.description || '' };
  if (!name || !slug) {
    return res.status(400).render('admin/organiser-form', { organiser, events: [], isNew: true, error: 'Give the organiser a name.' });
  }
  const { rows: dup } = await pool.query(`SELECT 1 FROM organisers WHERE slug = $1`, [slug]);
  if (dup.length) {
    return res.status(400).render('admin/organiser-form', { organiser, events: [], isNew: true, error: `There is already an organiser with the address "${slug}". Change the name or the slug.` });
  }
  const { rows } = await pool.query(
    `INSERT INTO organisers (name, slug, website, description, facebook_url, instagram_url, x_url) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [name, slug, linkOrNull(b.website), String(b.description || '').trim() || null, linkOrNull(b.facebook_url), linkOrNull(b.instagram_url), linkOrNull(b.x_url)]
  );
  res.redirect(`/admin/organisers/${rows[0].id}/edit?saved=1`);
}));

router.get('/organisers/:id/edit', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`SELECT * FROM organisers WHERE id = $1`, [req.params.id]);
  if (!rows.length) return res.status(404).send('Organiser not found');
  const { rows: events } = await pool.query(
    `SELECT e.id, e.title, e.date_start, c.name AS club_name
     FROM events e JOIN clubs c ON c.id = e.club_id
     WHERE e.organiser_id = $1 ORDER BY e.date_start DESC`, [req.params.id]
  );
  res.render('admin/organiser-form', { organiser: rows[0], events, isNew: false, error: null, saved: req.query.saved === '1' });
}));

router.post('/organisers/:id/update', asyncHandler(async (req, res) => {
  const b = req.body;
  const { rows: [existing] } = await pool.query(`SELECT * FROM organisers WHERE id = $1`, [req.params.id]);
  if (!existing) return res.status(404).send('Organiser not found');
  const name = String(b.name || '').trim();
  const slug = slugify(String(b.slug || '').trim() || name);
  const fail = async (error) => {
    const { rows: events } = await pool.query(
      `SELECT e.id, e.title, e.date_start, c.name AS club_name FROM events e JOIN clubs c ON c.id = e.club_id
       WHERE e.organiser_id = $1 ORDER BY e.date_start DESC`, [existing.id]
    );
    return res.status(400).render('admin/organiser-form', {
      organiser: { ...existing, name, slug: b.slug || '', website: b.website || '', facebook_url: b.facebook_url || '', instagram_url: b.instagram_url || '', x_url: b.x_url || '', description: b.description || '' },
      events, isNew: false, error
    });
  };
  if (!name || !slug) return fail('Give the organiser a name.');
  const { rows: dup } = await pool.query(`SELECT 1 FROM organisers WHERE slug = $1 AND id <> $2`, [slug, existing.id]);
  if (dup.length) return fail(`There is already an organiser with the address "${slug}". Change the slug.`);
  await pool.query(
    `UPDATE organisers SET name = $1, slug = $2, website = $3, description = $4, facebook_url = $6, instagram_url = $7, x_url = $8 WHERE id = $5`,
    [name, slug, linkOrNull(b.website), String(b.description || '').trim() || null, existing.id, linkOrNull(b.facebook_url), linkOrNull(b.instagram_url), linkOrNull(b.x_url)]
  );
  res.redirect(`/admin/organisers/${existing.id}/edit?saved=1`);
}));

// Only an organiser with no events can be deleted, so no event is left without its series
router.post('/organisers/:id/delete', asyncHandler(async (req, res) => {
  const { rows: [n] } = await pool.query(`SELECT COUNT(*)::int AS n FROM events WHERE organiser_id = $1`, [req.params.id]);
  if (n.n === 0) await pool.query(`DELETE FROM organisers WHERE id = $1`, [req.params.id]);
  res.redirect(n.n === 0 ? '/admin/organisers?deleted=1' : `/admin/organisers/${req.params.id}/edit`);
}));

module.exports = router;
