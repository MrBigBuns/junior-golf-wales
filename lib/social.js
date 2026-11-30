// Data and wording for the social media cards: which events fall in a week or
// month, the text on each card, and ready-to-paste captions. The cards
// themselves are HTML and CSS (views/admin/cards, public/css/cards.css) and
// are saved as PNG in the browser.

const { SITE_URL } = require('./site');

const SIZES = {
  square: { w: 1080, h: 1080, label: 'Square', px: '1080 x 1080', use: 'Facebook and Instagram' },
  portrait: { w: 1080, h: 1350, label: 'Portrait', px: '1080 x 1350', use: 'Instagram and Facebook feeds' },
  // Same shape as portrait, but text and boxes sit further in from the sides so
  // nothing is trimmed in Instagram's profile grid, which centre-crops posts
  instagram: { w: 1080, h: 1350, label: 'Instagram', px: '1080 x 1350', use: 'Instagram, kept clear of the grid crop', layout: 'portrait' },
  landscape: { w: 1200, h: 630, label: 'Landscape', px: '1200 x 630', use: 'X and link previews' }
};
// The layout a size is built on (Instagram uses the portrait one)
const layoutOf = size => (SIZES[size] && SIZES[size].layout) || size;
// Most events on one round-up card; longer lists run over several cards
const ROWS = { square: 4, portrait: 6, landscape: 4 };
// Height the list has to fill, in the CSS's own units (see cards.css)
const LIST_SPACE = { square: 520, portrait: 730, landscape: 540 };
// Landscape rows are narrower, so they never run at full size
const K_MAX = { square: 1, portrait: 1, landscape: 0.8 };

// Cards and captions always carry the public address, even before SITE_URL
// is switched over in Render.
const PUBLIC_URL = process.env.SITE_URL ? SITE_URL : 'https://walesjuniorgolf.co.uk';
const PUBLIC_HOST = new URL(PUBLIC_URL).host;
// Instagram does not make links in captions clickable, so its version of a
// caption points to the link in the profile (the /instagram page) instead.
const igVersion = long => long.split(PUBLIC_URL).join('\u0000').replace(/\u0000\S*/g, 'link in bio');
const HASHTAGS = '#JuniorGolf #WelshGolf #GolfWales #JuniorGolfWales';
const REGIONS = ['North', 'Mid', 'South'];
const TAGS = { new: 'New event', open: 'Entries open', closing: 'Entries closing soon', soon: 'Coming up', none: '' };

// ---------- dates (plain YYYY-MM-DD strings, UK calendar) ----------
const iso = d => d.toISOString().slice(0, 10);
const parse = s => new Date(s + 'T00:00:00Z');
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(parse(s));
function londonToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
function addDays(s, n) { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); }
function weekStart(s) { const dow = (parse(s).getUTCDay() + 6) % 7; return addDays(s, -dow); } // Monday
function monthStart(s) { return s.slice(0, 7) + '-01'; }
function monthEnd(s) { const d = parse(monthStart(s)); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return iso(d); }
function addMonths(s, n) { const d = parse(monthStart(s)); d.setUTCMonth(d.getUTCMonth() + n); return iso(d); }
const f = (s, opts) => parse(s).toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts }).replace(/,/g, '');
// pg hands DATE columns back as local-midnight Date objects
const fd = (d, opts) => new Date(d).toLocaleDateString('en-GB', opts).replace(/,/g, '');

function rangeText(start, end) {
  const sameMonth = start.slice(0, 7) === end.slice(0, 7);
  const sameYear = start.slice(0, 4) === end.slice(0, 4);
  const a = f(start, sameMonth ? { day: 'numeric' } : sameYear ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' });
  return `${a} – ${f(end, { day: 'numeric', month: 'long', year: 'numeric' })}`;
}

// Works out the period from the admin page's query string
function resolvePeriod(q = {}) {
  const today = londonToday();
  const period = q.period === 'month' ? 'month' : 'week';
  const region = REGIONS.includes(q.region) ? q.region : '';
  const where = region ? `${region} Wales` : 'Wales';
  const given = isDate(q.start) ? q.start : (/^\d{4}-\d{2}$/.test(q.start || '') && isDate(q.start + '-01') ? q.start + '-01' : today);

  if (period === 'month') {
    const start = monthStart(given), end = monthEnd(given);
    return {
      period, region, start, end, prev: addMonths(start, -1), next: addMonths(start, 1),
      title: f(start, { month: 'long', year: 'numeric' }),
      subtitle: `Junior golf events across ${where}`,
      phrase: `in ${f(start, { month: 'long' })}`, where
    };
  }
  const start = weekStart(given), end = addDays(start, 6);
  const thisWeek = weekStart(today);
  const title = start === thisWeek ? 'This week' : start === addDays(thisWeek, 7) ? 'Next week' : `Week of ${f(start, { day: 'numeric', month: 'long' })}`;
  return {
    period, region, start, end, prev: addDays(start, -7), next: addDays(start, 7),
    title,
    subtitle: `Junior golf in ${where}, ${rangeText(start, end)}`,
    phrase: start === thisWeek ? 'this week' : start === addDays(thisWeek, 7) ? 'next week' : `in the week of ${f(start, { day: 'numeric', month: 'long' })}`,
    where
  };
}

// ---------- data ----------
async function roundupEvents(pool, p) {
  const params = [p.start, p.end];
  let regionSql = '';
  if (p.region) { params.push(p.region); regionSql = `AND c.region = $3`; }
  const { rows } = await pool.query(
    `SELECT e.id, e.slug, e.title, e.date_start, e.date_end, e.age_category,
            c.name AS club_name, c.county, c.region, c.instagram_url, c.x_url
     FROM events e JOIN clubs c ON c.id = e.club_id
     WHERE e.date_start BETWEEN $1 AND $2 AND e.status != 'cancelled' ${regionSql}
     ORDER BY e.date_start ASC, e.title ASC`,
    params
  );
  return rows;
}

const CARD_EVENT_SQL =
  `SELECT e.id, e.slug, e.title, e.date_start, e.date_end, e.age_category, e.gender, e.format, e.holes,
          e.entry_fee, e.entry_fee_tiers, e.entry_deadline, e.status, e.created_at, e.updated_at,
          c.id AS club_id, c.name AS club_name, c.county, c.region, c.instagram_url, c.x_url,
          o.name AS organiser_name, o.instagram_url AS org_instagram_url, o.x_url AS org_x_url,
          (c.course_photo_image IS NOT NULL OR c.course_image_url IS NOT NULL) AS has_photo,
          (c.logo_image IS NOT NULL OR c.logo_url IS NOT NULL) AS has_logo
   FROM events e JOIN clubs c ON c.id = e.club_id
   LEFT JOIN organisers o ON o.id = e.organiser_id`;
// Upcoming events, most recently added first: the list behind the link in
// the Instagram bio (/instagram)
async function recentEvents(pool, limit = 12) {
  const { rows } = await pool.query(
    `${CARD_EVENT_SQL}
     WHERE e.date_start >= CURRENT_DATE AND e.status != 'cancelled'
     ORDER BY e.created_at DESC, e.id DESC
     LIMIT $1`,
    [limit]
  );
  return rows;
}
async function cardEventById(pool, id) {
  const { rows } = await pool.query(`${CARD_EVENT_SQL} WHERE e.id = $1`, [Number(id) || 0]);
  return rows[0] || null;
}
async function cardEventBySlug(pool, slug) {
  const { rows } = await pool.query(`${CARD_EVENT_SQL} WHERE e.slug = $1`, [slug]);
  return rows[0] || null;
}

// A club's picture from our own address, so the browser can save the card
// as a PNG: the uploaded file, else the linked one fetched here. Any failure
// (slow site, odd format) returns null and the card falls back.
async function fetchImage(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { 'User-Agent': `WalesJuniorGolf/1.0 (+${PUBLIC_URL})` } });
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !/^image\//i.test(type)) return null;
    const data = Buffer.from(await res.arrayBuffer());
    return data.length > 8 * 1024 * 1024 ? null : { data, type };
  } catch (err) {
    return null;
  }
}
async function clubPhoto(pool, clubId) {
  const { rows } = await pool.query(
    `SELECT course_photo_image, course_photo_image_type, course_image_url FROM clubs WHERE id = $1`,
    [Number(clubId) || 0]
  );
  const c = rows[0];
  if (!c) return null;
  if (c.course_photo_image) return { data: c.course_photo_image, type: c.course_photo_image_type || 'image/jpeg' };
  return fetchImage(c.course_image_url);
}
async function clubLogo(pool, clubId) {
  const { rows } = await pool.query(
    `SELECT logo_image, logo_image_type, logo_url FROM clubs WHERE id = $1`,
    [Number(clubId) || 0]
  );
  const c = rows[0];
  if (!c) return null;
  if (c.logo_image) return { data: c.logo_image, type: c.logo_image_type || 'image/png' };
  return fetchImage(c.logo_url);
}

// ---------- wording ----------
const money = v => '£' + String(Number(v).toFixed(2)).replace(/\.00$/, '');
function feeText(ev) {
  const tiers = Array.isArray(ev.entry_fee_tiers) ? ev.entry_fee_tiers.map(t => Number(t.amount)).filter(n => n > 0) : [];
  if (tiers.length) return `From ${money(Math.min(...tiers))}`;
  if (ev.entry_fee != null && Number(ev.entry_fee) > 0) return `${money(ev.entry_fee)} entry`;
  return null;
}
function genderText(g) {
  const v = String(g || '').trim().toLowerCase();
  if (!v) return null;
  if (v === 'mixed' || v === 'any gender' || v === 'any') return 'Boys and girls';
  if (v.length > 34) return null;
  return v.charAt(0).toUpperCase() + v.slice(1);
}
function eventDateLine(ev, short) {
  const opts = short ? { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }
                     : { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' };
  if (ev.date_end && fd(ev.date_end) !== fd(ev.date_start)) {
    const month = short ? 'short' : 'long';
    const sameMonth = fd(ev.date_start, { month, year: 'numeric' }) === fd(ev.date_end, { month, year: 'numeric' });
    return `${fd(ev.date_start, sameMonth ? { day: 'numeric' } : { day: 'numeric', month })} – ${fd(ev.date_end, { day: 'numeric', month, year: 'numeric' })}`;
  }
  return fd(ev.date_start, opts);
}
function deadlineText(ev) {
  if (!ev.entry_deadline) return null;
  const d = new Date(ev.entry_deadline);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (d < today) return null;
  return `Enter by ${fd(d, { day: 'numeric', month: 'short' })}`;
}
function eventCardData(ev) {
  // Chips are short labels: long descriptions stay on the event page
  const brief = v => (v && String(v).trim().length <= 34 ? String(v).trim() : null);
  const format = brief(ev.format);
  const holes = ev.holes && !(format && /hole/i.test(format)) ? `${ev.holes} holes` : null;
  return {
    title: ev.title,
    dateLine: eventDateLine(ev),
    clubLine: [ev.club_name, ev.county || (ev.region ? `${ev.region} Wales` : null)].filter(Boolean).join(' · '),
    chips: [brief(ev.age_category), genderText(ev.gender), format, holes, feeText(ev), deadlineText(ev)].filter(Boolean),
    // The table on the event card: icon, label, value
    details: [
      ['age', 'Age Group', brief(ev.age_category)],
      ['field', 'Field', genderText(ev.gender)],
      ['format', 'Format', format],
      ['course', 'Course', ev.holes ? `${ev.holes} holes` : null],
      ['fee', 'Entry Fee', feeText(ev)],
      ['deadline', 'Deadline', deadlineText(ev)]
    ].filter(d => d[2]).map(([icon, label, value]) => ({ icon, label, value }))
  };
}

// ---------- round-up pages ----------
function roundupPages(events, size, perCard = ROWS) {
  return Math.max(1, Math.ceil(events.length / perCard[layoutOf(size)]));
}
function roundupRow(e) {
  return {
    weekday: fd(e.date_start, { weekday: 'short' }),
    day: new Date(e.date_start).getDate(),
    name: e.title,
    long: e.title.length > 27,
    meta: [e.club_name, e.county || (e.region ? `${e.region} Wales` : null),
      e.age_category && e.age_category.length <= 14 ? e.age_category : null].filter(Boolean)
  };
}
// The events for one card, spread evenly (8 events on 6-row cards run 4 + 4),
// plus --k: how far the rows shrink so that many fit.
function roundupPage(events, size, page, perCard = ROWS, rowOf = roundupRow) {
  const pages = roundupPages(events, size, perCard);
  const n = Math.min(Math.max(1, Number(page) || 1), pages);
  const per = Math.ceil(events.length / pages);
  const rows = events.slice((n - 1) * per, n * per).map(e => rowOf(e));
  const need = rows.length * 118 + Math.max(0, rows.length - 1) * 62;
  const k = Math.min(K_MAX[layoutOf(size)], LIST_SPACE[layoutOf(size)] / need);
  return { rows, page: n, pages, k: Math.round(k * 100) / 100 };
}

// Title size for the event card, so long names still fit on three lines
function titleSize(title) {
  const n = String(title || '').length;
  return n > 70 ? 54 : n > 52 ? 62 : n > 40 ? 70 : 76;
}

// ---------- captions ----------
// X allows 280 characters; a link always counts as 23 whatever its length.
function xLength(text) {
  return text.replace(/https?:\/\/\S+/g, 'x'.repeat(23)).length;
}
// Facebook, Instagram and X captions for a list of events: one line each,
// and for X as many lines as fit in 280 characters, then "+ n more"
function listCaptions(head, lines, xLines, link, hashtags = HASHTAGS) {
  const n = lines.length;
  const long = `${head}\n\n${lines.join('\n')}\n\nFull details and how to enter: ${link}\n\n${hashtags}`;
  const tail = `\n\nDetails: ${link}\n#JuniorGolf #WelshGolf`;
  let short = `${head}.`;
  const kept = [];
  for (const line of xLines) {
    const rest = n - kept.length - 1;
    const trial = `${head}\n\n${[...kept, line].join('\n')}${rest ? `\n+ ${rest} more` : ''}${tail}`;
    if (xLength(trial) > 280) break;
    kept.push(line);
  }
  if (kept.length) {
    const rest = n - kept.length;
    short = `${head}\n\n${kept.join('\n')}${rest ? `\n+ ${rest} more` : ''}`;
  }
  return { long, instagram: igVersion(long), short: short + tail };
}
function roundupCaptions(p, events) {
  const n = events.length;
  const head = `Junior golf in ${p.where} ${p.phrase}: ${n} event${n === 1 ? '' : 's'}`;
  const lines = events.map(e => `${fd(e.date_start, { weekday: 'short', day: 'numeric', month: 'short' })}: ${e.title}, ${e.club_name}${igHandle(e) ? ' ' + igHandle(e) : ''}`);
  // X: name the club by its X handle where we have one
  const xLines = events.map(e => `${fd(e.date_start, { weekday: 'short', day: 'numeric', month: 'short' })}: ${e.title}, ${xHandle(e) || e.club_name}`);
  return listCaptions(head, lines, xLines, `${PUBLIC_URL}/events`);
}
function eventCaptions(ev, tagKey) {
  const lead = { new: 'New event', open: 'Entries now open', closing: 'Entries closing soon', soon: 'Coming up' }[tagKey] || 'Junior golf';
  const d = eventCardData(ev);
  const orgIg = handleFrom(ev.org_instagram_url, IG_RE);
  const orgX = handleFrom(ev.org_x_url, X_RE);
  const link = `${PUBLIC_URL}/events/${ev.slug}`;
  const long = [
    `${lead}: ${ev.title} at ${ev.club_name}${igHandle(ev) ? ' ' + igHandle(ev) : ''}`,
    d.dateLine,
    d.chips.length ? d.chips.join(' · ') : null,
    orgIg ? `Run by ${ev.organiser_name} ${orgIg}` : null,
    ev.organiser_name ? `Hosted by ${ev.club_name}${igHandle(ev) ? ' ' + igHandle(ev) : ''}` : null,
    '',
    `Details and how to enter: ${link}`,
    '',
    HASHTAGS
  ].filter(l => l !== null).join('\n');

  const tail = `\n${link}\n#JuniorGolf #WelshGolf`;
  let body = `${lead}: ${ev.title} at ${xHandle(ev) || ev.club_name}, ${eventDateLine(ev, true)}.`;
  if (orgX && xLength(`${body} With ${orgX}${tail}`) <= 280) body += ` With ${orgX}`;
  if (xLength(body + tail) > 280) body = `${lead}: ${ev.title}, ${eventDateLine(ev, true)}.`;
  if (xLength(body + tail) > 280) body = body.slice(0, 280 - xLength(tail) - 1).trimEnd() + '…';
  return { long, instagram: igVersion(long), short: body + tail };
}

// ---------- tour card ----------
// One card (or a few) listing every upcoming event of a tour: the PING Welsh
// Junior Tour, Faldo Futures and so on. A tour runs across months, so the
// date block shows the month instead of the weekday.
const TOUR_ROWS = { square: 5, portrait: 7, landscape: 4 };

// Tours with something coming up, for the picker
async function tourList(pool) {
  const { rows } = await pool.query(
    `SELECT o.id, o.name, count(e.id)::int AS upcoming
     FROM organisers o
     JOIN events e ON e.organiser_id = o.id AND e.date_start >= $1 AND e.status != 'cancelled'
     GROUP BY o.id, o.name ORDER BY o.name`,
    [londonToday()]
  );
  return rows;
}
async function tourData(pool, id) {
  const { rows: [organiser] } = await pool.query(`SELECT id, name, slug FROM organisers WHERE id = $1`, [Number(id) || 0]);
  if (!organiser) return null;
  const { rows: events } = await pool.query(
    `SELECT e.id, e.slug, e.title, e.date_start, e.date_end,
            c.name AS club_name, c.county, c.region, c.instagram_url, c.x_url
     FROM events e JOIN clubs c ON c.id = e.club_id
     WHERE e.organiser_id = $1 AND e.date_start >= $2 AND e.status != 'cancelled'
     ORDER BY e.date_start ASC, e.title ASC`,
    [organiser.id, londonToday()]
  );
  return { organiser, events };
}
// "PING Welsh Junior Tour: Event 1" is "Event 1" on that tour's own card
function tourLabel(e, organiser) {
  const rest = String(e.title).replace(new RegExp('^' + organiser.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*[:\\-–]?\\s*', 'i'), '').trim();
  return rest || e.title;
}
function tourHead(tour) {
  const { organiser, events } = tour;
  const n = events.length;
  const first = events[0].date_start, last = events[n - 1].date_start;
  const same = fd(first, { day: 'numeric', month: 'long', year: 'numeric' }) === fd(last, { day: 'numeric', month: 'long', year: 'numeric' });
  const span = same ? fd(first, { day: 'numeric', month: 'long', year: 'numeric' })
    : `${fd(first, { day: 'numeric', month: 'long' })} to ${fd(last, { day: 'numeric', month: 'long', year: 'numeric' })}`;
  return { title: organiser.name, subtitle: `${n} event${n === 1 ? '' : 's'} · ${span}` };
}
// Long tour names get a smaller heading so they stay on one or two lines
function tourHeadingPx(title, size) {
  if (layoutOf(size) === 'landscape') return null;
  const width = size === 'instagram' ? 800 : 880;
  return Math.max(48, Math.min(92, Math.floor(width / (String(title).length * 0.56))));
}
function tourPages(tour, size) { return roundupPages(tour.events, size, TOUR_ROWS); }
function tourPage(tour, size, page) {
  return roundupPage(tour.events, size, page, TOUR_ROWS, e => {
    const name = e.club_name.replace(/\s+(Golf\s+(Club|Course|Links)|GC)$/i, '').trim() || e.club_name;
    return {
      weekday: fd(e.date_start, { month: 'short' }).slice(0, 3), // Sep, not Sept
      day: new Date(e.date_start).getDate(),
      name,
      long: name.length > 27,
      meta: [tourLabel(e, tour.organiser), e.county || (e.region ? `${e.region} Wales` : null)].filter(Boolean)
    };
  });
}
function tourCaptions(tour) {
  const { organiser, events } = tour;
  const n = events.length;
  const head = `${organiser.name}: ${n} upcoming event${n === 1 ? '' : 's'}`;
  const day = e => fd(e.date_start, { weekday: 'short', day: 'numeric', month: 'short' });
  const lines = events.map(e => `${day(e)}: ${e.club_name} (${tourLabel(e, organiser)})${igHandle(e) ? ' ' + igHandle(e) : ''}`);
  const xLines = events.map(e => `${day(e)}: ${xHandle(e) || e.club_name} (${tourLabel(e, organiser)})`);
  return listCaptions(head, lines, xLines, `${PUBLIC_URL}/tours/${organiser.slug}`);
}

// ---------- new events card ----------
// Several newly added events on one card: the admin ticks the ones to announce
// (anything added in the last 7 days is ticked to start with).
const NEW_SQL = `SELECT e.id, e.slug, e.title, e.date_start, e.date_end, e.created_at,
        c.name AS club_name, c.county, c.region, c.instagram_url, c.x_url
 FROM events e JOIN clubs c ON c.id = e.club_id`;
async function newEventsList(pool, limit = 20) {
  const { rows } = await pool.query(
    `${NEW_SQL} WHERE e.date_start >= $1 AND e.status != 'cancelled'
     ORDER BY e.created_at DESC, e.id DESC LIMIT $2`,
    [londonToday(), limit]
  );
  return rows;
}
async function newEventsByIds(pool, ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(n => n > 0))].slice(0, 30);
  if (!list.length) return [];
  const { rows } = await pool.query(
    `${NEW_SQL} WHERE e.id = ANY($1::int[]) AND e.status != 'cancelled' ORDER BY e.date_start ASC, e.title ASC`,
    [list]
  );
  return rows;
}
function newEventsHead(events) {
  const n = events.length;
  return { title: 'New events', subtitle: `${n} junior event${n === 1 ? '' : 's'} just added in Wales` };
}
function newEventsPages(events, size) { return roundupPages(events, size); }
function newEventsPage(events, size, page) {
  return roundupPage(events, size, page, ROWS, e => ({
    weekday: fd(e.date_start, { month: 'short' }).slice(0, 3),
    day: new Date(e.date_start).getDate(),
    name: newEventsClub(e),
    long: false,
    meta: [newEventsLabel(e)]
  }));
}
// The club is the big line, so its name comes out of the event title
// ("Haverfordwest Junior Open (9 holes)" -> "Junior Open (9 holes)")
function newEventsClub(e) {
  return e.club_name.replace(/\s+(Golf\s+(Club|Course|Links)|GC)$/i, '').trim() || e.club_name;
}
function newEventsLabel(e) {
  const club = newEventsClub(e).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const label = String(e.title).replace(new RegExp('\\b' + club + '\\b', 'i'), '')
    .replace(/\s*[:\-–]\s*$/, '').replace(/^\s*[:\-–]\s*/, '').replace(/\s+/g, ' ').trim();
  return label || e.title;
}
function newEventsCaptions(events) {
  const n = events.length;
  const head = `New on Wales Junior Golf: ${n} event${n === 1 ? '' : 's'} just added`;
  const day = e => fd(e.date_start, { weekday: 'short', day: 'numeric', month: 'short' });
  const lines = events.map(e => `${day(e)}: ${e.title}, ${e.club_name}${igHandle(e) ? ' ' + igHandle(e) : ''}`);
  const xLines = events.map(e => `${day(e)}: ${e.title}, ${xHandle(e) || e.club_name}`);
  return listCaptions(head, lines, xLines, `${PUBLIC_URL}/events`);
}

// ---------- event-day "Good luck" card ----------
// Posted on the morning of a competition day: one event gets a photo card,
// several get a list. Events running over several days count on each day.
function resolveDay(q = {}) {
  const today = londonToday();
  const date = isDate(q.day) ? q.day : today;
  return {
    date, today, tomorrow: addDays(today, 1), prev: addDays(date, -1), next: addDays(date, 1),
    dateLine: f(date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
    isToday: date === today
  };
}

async function dayEvents(pool, date) {
  const { rows } = await pool.query(
    `SELECT e.id, e.slug, e.title, e.date_start, e.date_end, e.start_time, e.age_category,
            c.id AS club_id, c.name AS club_name, c.county, c.region,
            c.instagram_url, c.x_url, c.facebook_url,
            (c.course_photo_image IS NOT NULL OR c.course_image_url IS NOT NULL) AS has_photo,
            (c.logo_image IS NOT NULL OR c.logo_url IS NOT NULL) AS has_logo
     FROM events e JOIN clubs c ON c.id = e.club_id
     WHERE $1::date BETWEEN e.date_start AND COALESCE(e.date_end, e.date_start)
       AND e.status != 'cancelled'
     ORDER BY (e.date_start = $1::date) DESC, e.start_time ASC NULLS LAST, e.title ASC`,
    [date]
  );
  return rows;
}

// "08:30:00" -> "8:30", only on the event's first day
function startText(ev, date) {
  if (!ev.start_time || fd(ev.date_start) !== f(date)) return null;
  const [h, m] = String(ev.start_time).split(':');
  return `${Number(h)}:${m}`;
}

// Most events on a card (the last row becomes "+ N more" when there are
// more), the room the list has, and the largest row size, per card size
const GOODLUCK_ROWS = { square: 3, portrait: 5, landscape: 3 };
const GOODLUCK_SPACE = { square: 450, portrait: 600, landscape: 470 };
const GOODLUCK_K_MAX = { square: 1, portrait: 1, landscape: 0.75 };

// photo: a chosen club photo id, or 'main' for the club's usual photo; either one
// is used instead of the logo
function goodLuckCard(events, size, date, photo) {
  const where = ev => ev.county || (ev.region ? `${ev.region} Wales` : null);
  if (events.length === 1) {
    const ev = events[0];
    const n = ev.title.length;
    return {
      one: true,
      name: ev.title,
      nameClass: n > 60 ? 'xl' : n > 40 ? 'l' : '',
      meta: [ev.club_name, where(ev)].filter(Boolean),
      // The club's logo; without one, its course photo or the default picture
      logoUrl: ev.has_logo && !photo ? `/admin/social/logo/${ev.club_id}` : null,
      photoUrl: photo && photo !== 'main' ? `/admin/photos/${Number(photo)}/image`
        : (ev.has_photo ? `/admin/social/photo/${ev.club_id}` : null)
    };
  }
  // Too many for the card: keep one row free for "+ N more"
  const max = GOODLUCK_ROWS[layoutOf(size)];
  const shown = events.length > max ? events.slice(0, max - 1) : events;
  const more = events.length - shown.length;
  const rows = shown.map(e => ({
    time: startText(e, date),
    name: e.title,
    long: e.title.length > 28,
    meta: [e.club_name, where(e), e.age_category && e.age_category.length <= 14 ? e.age_category : null].filter(Boolean)
  }));
  const need = rows.length * 164 + Math.max(0, rows.length - 1) * 20 + (more ? 50 : 0);
  const k = Math.min(GOODLUCK_K_MAX[layoutOf(size)], GOODLUCK_SPACE[layoutOf(size)] / need);
  return { one: false, rows, more, anyTime: rows.some(r => r.time), k: Math.round(k * 100) / 100 };
}

// A club's handle from its profile link, for tagging in captions
function handleFrom(url, re) {
  if (!url) return null;
  try {
    const seg = new URL(url).pathname.split('/').filter(Boolean)[0] || '';
    return re.test(seg) ? '@' + seg : null;
  } catch (err) { return null; }
}
const IG_RE = /^(?!p$|reel$|explore$)[A-Za-z0-9._]{1,30}$/;
const X_RE = /^(?!home$|search$|i$)[A-Za-z0-9_]{1,15}$/;
const igHandle = c => handleFrom(c.instagram_url, IG_RE);
const xHandle = c => handleFrom(c.x_url, X_RE);

function goodLuckCaptions(day, events) {
  // Always "today": the post goes out on the morning of the event
  const when = 'today';
  let long, head, link;
  if (events.length === 1) {
    const ev = events[0];
    const tag = igHandle(ev);
    link = `${PUBLIC_URL}/events/${ev.slug}`;
    head = `Good luck to every junior teeing it up in the ${ev.title} at ${ev.club_name} ${when}. Pob lwc!`;
    long = `${head}${tag ? `\n\n${tag}` : ''}\n\nEvent details: ${link}\n\n${HASHTAGS}`;
  } else {
    link = `${PUBLIC_URL}/events`;
    head = `Good luck to every junior playing in ${events.length} events across Wales ${when}. Pob lwc!`;
    const lines = events.map(e => {
      const t = startText(e, day.date);
      const tag = igHandle(e);
      return `${t ? t + ' ' : ''}${e.title}, ${e.club_name}${tag ? ' ' + tag : ''}`;
    });
    long = `${head}\n\n${lines.join('\n')}\n\nAll the details: ${link}\n\n${HASHTAGS}`;
  }

  // X: name each club by its X handle where we have one, and stay under 280
  const tail = `\n\n${link}\n#JuniorGolf #WelshGolf`;
  const xLines = events.map(e => `${e.title}, ${xHandle(e) || e.club_name}`);
  const kept = [];
  for (const line of xLines) {
    const rest = events.length - kept.length - 1;
    const trial = `${head}\n\n${[...kept, line].join('\n')}${rest ? `\n+ ${rest} more` : ''}${tail}`;
    if (xLength(trial) > 280) break;
    kept.push(line);
  }
  const rest = events.length - kept.length;
  let short = kept.length ? `${head}\n\n${kept.join('\n')}${rest ? `\n+ ${rest} more` : ''}` : head;
  if (xLength(short + tail) > 280) short = short.slice(0, 280 - xLength(tail) - 1).trimEnd() + '…';
  return { long, instagram: igVersion(long), short: short + tail };
}

// ---------- club spotlight ----------
const { courseFigures } = require('./courses');
const { tipByNumber, TIPS } = require('./tips');

async function spotlightClub(pool, clubId) {
  const { rows } = await pool.query(
    `SELECT id, name, slug, region, county, address, website, description,
            holes, par, yardage, scorecard, main_course_name,
            instagram_url, x_url, facebook_url,
            (course_photo_image IS NOT NULL OR course_image_url IS NOT NULL) AS has_photo,
            (logo_image IS NOT NULL OR logo_url IS NOT NULL) AS has_logo
     FROM clubs WHERE id = $1 AND archived_at IS NULL`,
    [Number(clubId) || 0]
  );
  const club = rows[0];
  if (!club) return null;
  const { rows: events } = await pool.query(
    `SELECT title, slug, date_start, date_end FROM events
     WHERE club_id = $1 AND COALESCE(date_end, date_start) >= CURRENT_DATE AND status != 'cancelled'
     ORDER BY date_start ASC`,
    [club.id]
  );
  const { rows: extra } = await pool.query(`SELECT count(*)::int AS n FROM club_courses WHERE club_id = $1`, [club.id]);
  return { ...club, events, otherCourses: extra[0].n };
}

// A club's extra photos (without the image data), main course first, for
// choosing which one the spotlight card uses
async function spotlightPhotos(pool, clubId) {
  const { rows } = await pool.query(
    `SELECT p.id, p.caption, p.course_id, COALESCE(cc.name, c.main_course_name) AS course_name
     FROM club_photos p
     JOIN clubs c ON c.id = p.club_id
     LEFT JOIN club_courses cc ON cc.id = p.course_id
     WHERE p.club_id = $1
     ORDER BY (p.course_id IS NOT NULL), cc.sort_order, p.created_at, p.id`,
    [Number(clubId) || 0]
  );
  return rows;
}

// The opening of a description, cut at a sentence end where possible.
// If the first sentence is only a little over the limit it is kept whole, and
// a cut mid-sentence never ends on a dangling word ("... the estuary in...").
const DANGLING = /\s+(a|an|and|as|at|by|for|from|in|is|of|on|or|the|to|with)$/i;
function intro(text, max) {
  const first = String(text || '').split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  const stop = cut.lastIndexOf('. ');
  if (stop > max * 0.45) return cut.slice(0, stop + 1);
  const end = first.search(/[.!?](\s|$)/);
  if (end >= 0 && end + 1 <= max * 1.3) return first.slice(0, end + 1);
  let out = cut.replace(/[\s,;:]+\S*$/, '');
  while (DANGLING.test(out)) out = out.replace(DANGLING, '');
  return out.replace(/[\s,;:]+$/, '') + '\u2026';
}

// photoId: one of the club's extra photos, chosen for this card; without it
// the card uses the club's usual course photo
function spotlightCard(club, size, photoId) {
  const fig = courseFigures(club);
  const stats = [];
  if (fig.holes) stats.push({ value: fig.holes, label: 'Holes' });
  if (fig.par && !(fig.holes === 9 && fig.par > 45)) stats.push({ value: fig.par, label: 'Par' });
  if (fig.yardage) stats.push({ value: Number(fig.yardage).toLocaleString('en-GB'), label: 'Yards' });
  if (club.otherCourses) stats.push({ value: club.otherCourses + 1, label: 'Courses' });
  stats.push({ value: club.events.length, label: club.events.length === 1 ? 'Junior event' : 'Junior events' });
  const next = club.events[0];
  const n = club.name.length;
  return {
    name: club.name,
    nameClass: n > 34 ? 'xl' : n > 22 ? 'l' : '',
    where: [club.county, club.region ? `${club.region} Wales` : null].filter(Boolean).join(' · '),
    intro: club.description ? intro(club.description, { square: 120, portrait: 230, instagram: 190, landscape: 170 }[size] || 160) : null,
    stats: stats.slice(0, 4),
    next: next ? { title: next.title, date: eventDateLine(next, true) } : null,
    photoUrl: photoId ? `/admin/photos/${Number(photoId)}/image` : (club.has_photo ? `/admin/social/photo/${club.id}` : null),
    logoUrl: club.has_logo ? `/admin/social/logo/${club.id}` : null
  };
}

function spotlightCaptions(club) {
  const fig = courseFigures(club);
  const tag = igHandle(club);
  const link = `${PUBLIC_URL}/clubs/${club.slug}`;
  const where = [club.county, club.region ? `${club.region} Wales` : null].filter(Boolean).join(', ');
  const figures = fig.summary ? fig.summary.replace(/ · /g, ', ').replace(/yds$/, 'yards') : '';
  const events = club.events.slice(0, 4).map(e => `${eventDateLine(e, true)}: ${e.title}`);
  const parts = [`Club spotlight: ${club.name}${where ? ', ' + where : ''}`];
  if (club.description) parts.push(intro(club.description, 600));
  if (figures) parts.push(`The course: ${figures}.`);
  if (events.length) parts.push(`Junior events coming up:\n${events.join('\n')}${club.events.length > 4 ? `\n+ ${club.events.length - 4} more` : ''}`);
  if (tag) parts.push(`Follow the club: ${tag}`);
  parts.push(`Course details, scorecard and events: ${link}`);
  parts.push(`${HASHTAGS} #ClubSpotlight`);
  const long = parts.join('\n\n');

  const tail = `\n\n${link}\n#JuniorGolf #WelshGolf`;
  const next = club.events[0];
  const lines = [`Club spotlight: ${xHandle(club) || club.name}${club.county ? ', ' + club.county : ''}.`];
  if (figures) lines.push(`${figures.charAt(0).toUpperCase() + figures.slice(1)}.`);
  if (next) lines.push(`Next junior event: ${next.title}, ${eventDateLine(next, true)}.`);
  let short = lines[0];
  for (const l of lines.slice(1)) if (xLength(`${short}\n${l}${tail}`) <= 280) short += `\n${l}`;
  return { long, instagram: igVersion(long), short: short + tail };
}

// ---------- golf tip ----------
function tipCaptions(tip) {
  const link = PUBLIC_URL;
  const head = `Junior golf tip #${tip.number}: ${tip.title}`;
  const long = `${head}\n\n${tip.body}\n\nJunior golf events across Wales: ${link}\n\n${HASHTAGS} ${tip.tag}`;
  const tail = `\n\n${link}\n#JuniorGolf ${tip.tag}`;
  let short = `${head}\n\n${tip.body}`;
  if (xLength(short + tail) > 280) short = short.slice(0, 280 - xLength(tail) - 1).trimEnd() + '…';
  return { long, instagram: igVersion(long), short: short + tail };
}
function tipCard(tip) {
  const n = tip.body.length;
  return { ...tip, bodyClass: n > 150 ? 'l' : '', titleClass: tip.title.length > 26 ? 'l' : '' };
}

module.exports = {
  SIZES, layoutOf, ROWS, TAGS, REGIONS, PUBLIC_URL, PUBLIC_HOST,
  londonToday, resolvePeriod, roundupEvents, roundupPages, roundupPage, roundupCaptions,
  newEventsList, newEventsByIds, newEventsHead, newEventsPages, newEventsPage, newEventsCaptions,
  tourList, tourData, tourHead, tourHeadingPx, tourPages, tourPage, tourCaptions,
  cardEventById, cardEventBySlug, recentEvents, clubPhoto, clubLogo, eventCaptions, eventCardData, titleSize, rangeText,
  resolveDay, dayEvents, goodLuckCard, goodLuckCaptions,
  spotlightClub, spotlightPhotos, spotlightCard, spotlightCaptions, TIPS, tipByNumber, tipCard, tipCaptions
};
