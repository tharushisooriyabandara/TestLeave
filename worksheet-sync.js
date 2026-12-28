// Worksheet sync: copies leave from each linked person's Google Sheet work log into Leave Logs,
// then emails them to choose the leave type (the sheet only says "Leave").
//
// The sheet must be shared as "Anyone with the link can view". It is read as CSV, using the
// Delivergate work-log template: column A = Date (YYYY/MM/DD), column B = Log-in Time (or a note
// such as "Leave"), C–D = lunch out/in, E–F = AFK out/in, G = Log-off Time.
//
// A row is leave when its Log-in cell starts with "Leave" (full day), or when the row has work
// times and a cell starting with "Leave" (half day). Cover notes in the leave cell, such as
// "Will be covered on 2026/04/25" or "COVERED BY: Dec 13 (Sun) 9.30 AM - 6.30 PM", make it
// covered leave. Synced entries have ids "ws_<user>_<date>", so manual entries are never touched.

const crypto = require('crypto');
const { emailConfigured, getTransporter, todayIso } = require('./leave-email');

// ── Tables (created on first use) ──
async function ensureTables(pool) {
	await pool.query(
		'CREATE TABLE IF NOT EXISTS worksheet_links (' +
		'  user_id     VARCHAR(64)  NOT NULL,' +
		'  email       VARCHAR(190) NOT NULL,' +
		'  sheet_url   VARCHAR(500) NOT NULL,' +
		'  last_sync_at DATETIME    NULL,' +
		'  last_result TEXT         NULL,' +
		'  PRIMARY KEY (user_id)' +
		') ENGINE=InnoDB');
	await pool.query(
		'CREATE TABLE IF NOT EXISTS leave_type_requests (' +
		'  entry_id    VARCHAR(64)  NOT NULL,' +
		'  user_id     VARCHAR(64)  NOT NULL,' +
		'  asked_on    DATE         NOT NULL,' +
		'  reminded_on DATE         NULL,' +
		'  PRIMARY KEY (entry_id)' +
		') ENGINE=InnoDB');
}

// ── Reading the sheet ──
/** Google Sheets link → CSV export link of the same tab. */
function csvUrl(sheetUrl) {
	const id = (String(sheetUrl).match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/) || [])[1];
	if (!id) throw Object.assign(new Error('That is not a Google Sheets link'), { status: 400 });
	const gid = (String(sheetUrl).match(/[#?&]gid=(\d+)/) || [])[1];
	return 'https://docs.google.com/spreadsheets/d/' + id + '/export?format=csv' + (gid ? '&gid=' + gid : '');
}

/** Minimal CSV parser: quoted cells, "" escapes and line breaks inside quotes. */
function parseCsv(text) {
	const rows = [];
	let row = [], cell = '', quoted = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
			else if (ch === '"') quoted = false;
			else cell += ch;
		} else if (ch === '"') quoted = true;
		else if (ch === ',') { row.push(cell); cell = ''; }
		else if (ch === '\n' || ch === '\r') {
			if (ch === '\r' && text[i + 1] === '\n') i++;
			row.push(cell); rows.push(row); row = []; cell = '';
		} else cell += ch;
	}
	if (cell || row.length) { row.push(cell); rows.push(row); }
	return rows;
}

const sheetId = url => (String(url).match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/) || [])[1];
const hasGid = url => /[#?&]gid=\d+/.test(String(url));

/** Tabs of a shared spreadsheet: [{ name, gid }], read from its public web view. */
async function listTabs(sheetUrl, cache) {
	const id = sheetId(sheetUrl);
	if (!id) throw Object.assign(new Error('That is not a Google Sheets link'), { status: 400 });
	if (cache && cache.has(id)) return cache.get(id);
	const tabs = await readTabs(id);
	if (cache) cache.set(id, tabs);
	return tabs;
}
async function readTabs(id) {
	const res = await fetch('https://docs.google.com/spreadsheets/d/' + id + '/htmlview', { redirect: 'follow' });
	const html = res.ok ? await res.text() : '';
	const unJs = s => s.replace(/\\x([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16)))
		.replace(/\\u([0-9a-f]{4})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\(.)/g, '$1');
	const tabs = [];
	const re = /items\.push\(\{name: "((?:[^"\\]|\\.)*)",[^}]*?gid: "(\d+)"/g;
	let m;
	while ((m = re.exec(html))) tabs.push({ name: unJs(m[1]), gid: m[2] });
	if (!tabs.length) throw new Error('Could not read the worksheet tabs. Check that it is shared as "Anyone with the link can view".');
	return tabs;
}

/** The tab named after the employee: full name, then first name, then any one word of their name. */
function matchTab(tabs, name) {
	const norm = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
	const full = norm(name), words = full.split(' ').filter(Boolean);
	if (!words.length) return null;
	const byName = n => tabs.filter(t => norm(t.name) === n);
	const exact = byName(full);
	if (exact.length === 1) return exact[0];
	const first = byName(words[0]);
	if (first.length === 1) return first[0];
	const anyWord = tabs.filter(t => words.includes(norm(t.name)));
	return anyWord.length === 1 ? anyWord[0] : null;
}

/**
 * The link to read for an employee. A link to one tab (with gid=) is used as it is. A link to the
 * whole spreadsheet finds the tab named after the employee.
 */
async function resolveSheet(sheetUrl, employeeName, cache) {
	if (hasGid(sheetUrl)) return { url: sheetUrl, tab: null };
	const tabs = await listTabs(sheetUrl, cache);
	const tab = matchTab(tabs, employeeName);
	if (!tab) {
		throw new Error('No tab named after ' + (employeeName || 'this employee') + ' in the worksheet. Name their tab with their first name, ' +
			'or paste the link to their tab. Tabs: ' + tabs.map(t => t.name).join(', ') + '.');
	}
	return { url: 'https://docs.google.com/spreadsheets/d/' + sheetId(sheetUrl) + '/edit#gid=' + tab.gid, tab: tab.name };
}

async function fetchSheet(sheetUrl) {
	const res = await fetch(csvUrl(sheetUrl), { redirect: 'follow' });
	const type = res.headers.get('content-type') || '';
	if (!res.ok || !type.includes('text/csv')) {
		throw new Error('Could not read the worksheet. Check the link, and that it is shared as "Anyone with the link can view".');
	}
	return parseCsv(await res.text());
}

// ── Understanding rows ──
// "9.19 AM", "9:22:46 AM", "2.05 P.M.", "12.15.38 P.M."
const AMPM = '([AP])\\.?\\s*M\\.?';
const isTime = s => new RegExp('^\\d{1,2}[.:]\\d{2}(?:[.:]\\d{2})?\\s*' + AMPM + '$', 'i').test(String(s || '').trim());
/**
 * A cell is a leave note when any line in it contains the word "leave" or "leaves" ("Leave", "On leave",
 * "Half day leave", "Sick leave", ...). A line that also mentions "cover" is skipped: it is a
 * covering day's task note ("Covered full day for Dec 21 leave", "04/20 leave cover"), and so is
 * a power outage / power cut ("Power Outage Leave").
 */
// Power outages / power cuts are not leave, even when written as "Power Outage Leave".
const POWER_CUT = /power[\s-]*(outage|cut|failure)|powercut/i;
// A covering day's note mentions cover before the leave ("Covered full day for Dec 21 leave",
// "Work Coverage for Leave Taken on 03 June") or says "leave cover". A leave note says leave first
// and may then say how it is covered ("Leave (Half-day) - covered on 13th Dec 2026").
function isLeaveLine(line) {
	const m = /\bleaves?\b/i.exec(line);
	if (!m || POWER_CUT.test(line)) return false;
	if (/cover/i.test(line.slice(0, m.index))) return false;
	return !/\bleaves?\s+cover/i.test(line);
}
function isLeaveNote(cell) {
	return String(cell || '').split(/\n/).some(isLeaveLine);
}
// Task descriptions mention leave in other senses ("Bay Leaves menu update", "Leave at my door"), so there
// a line counts only when it starts with the leave ("Leave (Half-day) - …", "On leave", "Exam leave"),
// or says they had to leave early.
const LEAVE_FIRST = /^[\s\-–•*]*(?:(?:on|half[\s-]*day|full[\s-]*day|exam|sick|medical|annual|casual|study|personal|unpaid|compensatory|short|special)\s+)*leaves?\b/i;
function isTaskLeaveNote(cell) {
	return String(cell || '').split(/\n/).some(line => isLeaveLine(line) && (LEAVE_FIRST.test(line) || /\bleave\s+early\b/i.test(line)));
}
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = n => String(n).padStart(2, '0');

function to24(h, m, ap) {
	let hh = Number(h) % 12;
	if (/p/i.test(ap)) hh += 12;
	return pad(hh) + ':' + pad(m);
}

/** "Dec 13" has no year: pick the year that puts it closest to the leave day. */
function nearestYear(month, day, leaveIso) {
	const ly = Number(leaveIso.slice(0, 4));
	const leaveT = Date.parse(leaveIso + 'T00:00:00Z');
	let best = null;
	for (const y of [ly - 1, ly, ly + 1]) {
		const iso = y + '-' + pad(month) + '-' + pad(day);
		const diff = Math.abs(Date.parse(iso + 'T00:00:00Z') - leaveT);
		if (!best || diff < best.diff) best = { iso, diff };
	}
	return best.iso;
}

/** "11/26/2026" with order 'mdy', or "26/11/2026" with 'dmy' → "2026-11-26" (null if not a real date). */
function dmyIso(a, b, y, order) {
	const [mo, d] = order === 'dmy' ? [Number(b), Number(a)] : [Number(a), Number(b)];
	const iso = y + '-' + pad(mo) + '-' + pad(d);
	const t = new Date(iso + 'T00:00:00Z');
	return mo >= 1 && mo <= 12 && !Number.isNaN(t.getTime()) && t.getUTCDate() === d ? iso : null;
}

/**
 * Which way round a sheet writes day and month in "11/26/2026"-style dates: a first number over 12
 * means day first, a second number over 12 means month first. If neither shows up, month first
 * (Google Sheets' default).
 */
function dateOrder(rows) {
	let dmy = 0, mdy = 0;
	for (const r of rows) {
		const m = String(r[0] || '').trim().match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})\b/);
		if (!m) continue;
		if (Number(m[1]) > 12) dmy++;
		if (Number(m[2]) > 12) mdy++;
	}
	return dmy > mdy ? 'dmy' : 'mdy';
}

/**
 * Column A date: "2026/01/02", "2026-01-02", or "1/2/2026" read with the sheet's order. Text after the
 * date ("2026/06/03 - Leave") is returned as rest. Null when the cell doesn't start with a date.
 */
function rowDate(cell, order) {
	const v = String(cell || '').trim();
	let m = v.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})(?![\d\/-])\s*[-–:,]?\s*([\s\S]*)$/);
	if (m) { const date = dmyIso(m[3], m[2], m[1], 'dmy'); return date && { date, rest: m[4].trim() }; }
	m = v.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})(?![\d\/.-])\s*[-–:,]?\s*([\s\S]*)$/);
	if (m) { const date = dmyIso(m[1], m[2], m[3], order); return date && { date, rest: m[4].trim() }; }
	return null;
}

/** Cover days written in a leave note. Returns { covers, unreadable }. */
function parseCovers(note, leaveIso, order) {
	const covers = [];
	const lines = String(note).split(/\n/).slice(0); // the first line is usually just "Leave"
	for (const line of lines) {
		const dates = [];
		for (const m of line.matchAll(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/g)) dates.push(m[1] + '-' + pad(m[2]) + '-' + pad(m[3]));
		// "17th October 2026", "13th Dec 2026", "03 June" (no year: the nearest one)
		for (const m of line.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:,?\s+(\d{4}))?/gi)) {
			const mo = MONTHS[m[2].toLowerCase()], d = Number(m[1]);
			const iso = m[3] ? dmyIso(d, mo, m[3], 'dmy') : nearestYear(mo, d, leaveIso);
			if (iso) dates.push(iso);
		}
		for (const m of line.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/gi)) {
			dates.push(nearestYear(MONTHS[m[1].toLowerCase()], Number(m[2]), leaveIso));
		}
		for (const m of line.matchAll(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})\b/g)) {
			const iso = dmyIso(m[1], m[2], m[3], order);
			if (iso) dates.push(iso);
		}
		const t = line.match(new RegExp('(\\d{1,2})[.:](\\d{2})(?:[.:]\\d{2})?\\s*' + AMPM + '\\s*(?:-|–|to)\\s*(\\d{1,2})[.:](\\d{2})(?:[.:]\\d{2})?\\s*' + AMPM, 'i'));
		for (const date of dates) {
			if (date === leaveIso) continue;
			covers.push(t ? { date, kind: 'time', from: to24(t[1], t[2], t[3]), to: to24(t[4], t[5], t[6]) } : { date, kind: 'full' });
		}
	}
	const unreadable = !covers.length && /cover/i.test(note);
	return { covers, unreadable };
}

/** Leave days found in the sheet rows: [{ date, half, covers, note }], plus problems to show the admin. */
function readLeave(rows) {
	const leave = [], problems = [];
	const order = dateOrder(rows);
	const seen = new Set();
	let minDate = null, maxDate = null;
	// A day is its dated row plus the rows under it with nothing in column A (more tasks for that day).
	const days = [];
	let day = null;
	for (const r of rows) {
		const d = rowDate(r[0], order);
		if (d) { day = { date: d.date, rest: d.rest, row: r, more: [] }; days.push(day); continue; }
		const a = String(r[0] || '').trim();
		if (!a) { if (day) day.more.push(...r.slice(1).map(String)); continue; }
		day = null; // a heading such as "SPRINT 12" or a holiday line ends the day
		if (isLeaveNote(a)) problems.push('leave note without a date, not copied: "' + a.replace(/\s+/g, ' ') + '"');
	}
	for (const { date, rest, row: r, more } of days) {
		if (!minDate || date < minDate) minDate = date;
		if (!maxDate || date > maxDate) maxDate = date;
		const login = String(r[1] || '');
		const workTimes = [2, 3, 4, 5, 6].some(i => isTime(r[i])) || isTime(login);
		// Text after the date ("2026/06/03 - Leave"), then the Log-in Time cell, then any other column
		// (e.g. Task Description), then the rows under it.
		const note = [rest, login].find(isLeaveNote) || [...r.slice(2).map(String), ...more].find(isTaskLeaveNote);
		if (!note) continue;
		// "half day" / "full day" in the note decides; otherwise work times in the row mean a half day.
		const leaveLine = note.split('\n').find(isLeaveLine) || note;
		const half = /half/i.test(leaveLine) ? true : /full/i.test(leaveLine) ? false : workTimes;
		if (seen.has(date)) { problems.push(date + ': written on more than one row, only the first is used'); continue; }
		seen.add(date);
		const { covers, unreadable } = parseCovers(note, date, order);
		if (unreadable) problems.push(date + ': cover note not understood ("' + note.replace(/\s+/g, ' ').trim() + '")');
		leave.push({ date, half, covers, note: note.trim() });
	}
	return { leave, problems, minDate, maxDate };
}

// ── Syncing one person ──
const entryId = (userId, date) => 'ws_' + userId + '_' + date;

/** cache: optional Map shared across several syncs, so a spreadsheet's tab list is read once. */
async function syncOne(pool, link, ensureLeaveTypes, cache) {
	await ensureLeaveTypes();
	const [[profile]] = await pool.query('SELECT name FROM leave_profiles WHERE id = ?', [link.user_id]);
	const sheet = await resolveSheet(link.sheet_url, profile && profile.name, cache);
	const rows = await fetchSheet(sheet.url);
	const { leave, problems, minDate, maxDate } = readLeave(rows);
	if (!minDate) throw new Error('No dated rows found. Is this the work-log tab (dates like 2026/01/02 or 1/2/2026 in column A)?');
	// Earlier versions labelled copied leave "From worksheet": clear that note.
	await pool.query("UPDATE leave_entries SET extra_note = NULL WHERE user_id = ? AND id LIKE 'ws\\_%' AND extra_note = 'From worksheet'", [link.user_id]);
	const [existing] = await pool.query(
		'SELECT id, `date`, type, full_or_half, cover_details FROM leave_entries WHERE user_id = ? AND `date` BETWEEN ? AND ?',
		[link.user_id, minDate, maxDate]);
	const byId = new Map(existing.map(e => [e.id, e]));
	const manualDates = new Set(existing.filter(e => !String(e.id).startsWith('ws_')).map(e => String(e.date).slice(0, 10)));
	let added = 0, updated = 0, removed = 0, skipped = 0;
	const wanted = new Set();
	for (const l of leave) {
		if (manualDates.has(l.date)) { skipped++; continue; } // already entered by hand in the app
		const id = entryId(link.user_id, l.date);
		wanted.add(id);
		const fullOrHalf = l.covers.length ? 'covered' : l.half ? 'half' : 'full';
		const covers = JSON.stringify(l.covers);
		const old = byId.get(id);
		if (!old) {
			await pool.query('INSERT INTO leave_entries SET ?', [{
				id, user_id: link.user_id, type: 'pending', date: l.date, full_or_half: fullOrHalf,
				cover_details: covers
			}]);
			added++;
		} else {
			const oldCovers = JSON.stringify(typeof old.cover_details === 'string' ? JSON.parse(old.cover_details || '[]') : (old.cover_details || []));
			// Only while still waiting for the person: after they fill in the form, their answer wins.
			if (old.type === 'pending' && (old.full_or_half !== fullOrHalf || oldCovers !== covers)) {
				await pool.query('UPDATE leave_entries SET full_or_half = ?, cover_details = ? WHERE id = ?', [fullOrHalf, covers, id]);
				updated++;
			}
		}
	}
	// Leave removed from the sheet is removed here too (only synced entries, only the sheet's dates).
	for (const e of existing) {
		if (String(e.id).startsWith('ws_') && !wanted.has(e.id)) {
			await pool.query('DELETE FROM leave_entries WHERE id = ?', [e.id]);
			await pool.query('DELETE FROM leave_type_requests WHERE entry_id = ?', [e.id]);
			removed++;
		}
	}
	const [[{ waiting }]] = await pool.query(
		"SELECT COUNT(*) AS waiting FROM leave_entries WHERE user_id = ? AND type = 'pending'", [link.user_id]);
	const parts = [(sheet.tab ? 'Tab "' + sheet.tab + '": ' : '') + leave.length + ' leave day' + (leave.length === 1 ? '' : 's') + ' in sheet'];
	if (added) parts.push(added + ' added');
	if (updated) parts.push(updated + ' updated');
	if (removed) parts.push(removed + ' removed');
	if (skipped) parts.push(skipped + ' already in app');
	if (waiting) parts.push(waiting + ' waiting for type');
	const summary = parts.join(', ') + (problems.length ? '. Check: ' + problems.join('; ') : '');
	await pool.query('UPDATE worksheet_links SET last_sync_at = NOW(), last_result = ? WHERE user_id = ?', [summary, link.user_id]);
	return { user_id: link.user_id, tab: sheet.tab, added, updated, removed, skipped, waiting, problems, summary };
}

// ── "Which leave type?" emails ──
function linkSecret() {
	const s = process.env.LINK_SECRET || process.env.CRON_SECRET ||
		(process.env.DB_PASSWORD ? 'db:' + process.env.DB_HOST + ':' + process.env.DB_PASSWORD : '');
	if (!s) throw new Error('Set LINK_SECRET (any long random text) so leave type links can be signed.');
	return s;
}
const sign = (id, type) => crypto.createHmac('sha256', linkSecret()).update(id + '|' + type).digest('hex').slice(0, 32);
function verify(id, type, sig) {
	const good = sign(id, type);
	return typeof sig === 'string' && sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}

const TYPE_LABELS = { annual: 'Annual', casual: 'Casual', study: 'Study', other: 'Additional' };
const TYPE_COLORS = { annual: '#1d4ed8', casual: '#0f766e', study: '#7c3aed', other: '#b45309' };

function parseJson(v, fallback) {
	if (v == null) return fallback;
	if (typeof v !== 'string') return v;
	try { return JSON.parse(v); } catch { return fallback; }
}

/** Leave types the person may take on that date, from their leave years (Additional is always allowed). */
function allowedTypes(entitlements, date) {
	const years = parseJson(entitlements, []).filter(y => y && y.from && y.to);
	let year = null;
	years.forEach(y => { if (String(y.from).slice(0, 10) <= date && date <= String(y.to).slice(0, 10)) year = y; });
	if (!year) return ['annual', 'casual', 'other'];
	const out = [];
	if (Number(year.annual) > 0) out.push('annual');
	if (Number(year.casual != null ? year.casual : year.casualDays) > 0) out.push('casual');
	if (year.study_on != null ? year.study_on : Number(year.study) > 0) out.push('study');
	out.push('other');
	return out;
}

const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const LONG_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function fmtLongDate(iso) {
	const d = new Date(iso + 'T00:00:00Z');
	return LONG_DAYS[d.getUTCDay()] + ', ' + pad(d.getUTCDate()) + ' ' + LONG_MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function lengthLabel(e) {
	if (e.full_or_half === 'half') return 'Half Day';
	if (e.full_or_half !== 'covered') return 'Full Day';
	return 'Covered';
}

function buildQuestionEmail(name, entries, baseUrl, entitlements, reminder) {
	const first = String(name || '').trim().split(/\s+/)[0];
	const many = entries.length > 1;
	const subject = (reminder ? 'Reminder: ' : '') + 'Leave details needed – ' +
		(many ? entries.length + ' leave days' : fmtLongDate(String(entries[0].date).slice(0, 10)));
	const intro = (reminder ? 'This is a reminder. ' : '') +
		(many ? 'We noticed you added new leave records in your worksheet. Please fill in the leave details below. You can fill them all in at once.'
			: 'We noticed you added a new leave record in your worksheet. Please fill in the leave details below.');
	const TEXT = 'color:#1f2937;font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;';
	const btn = url => '<a href="' + esc(url) + '" style="display:inline-block;margin:0 0 6px;padding:9px 16px;border-radius:6px;background:#003366;' +
		'color:#ffffff;text-decoration:none;font-family:Segoe UI,Arial,sans-serif;font-size:14px;font-weight:600;">Fill in leave details</a>';
	if (many) {
		const userId = entries[0].user_id;
		const url = bulkUrl(baseUrl, userId);
		const lines = entries.map(e => fmtLongDate(String(e.date).slice(0, 10)) + ' (' + lengthLabel(e) + ')');
		const html = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;">' +
			'<tr><td style="padding:16px;background:#ffffff;' + TEXT + '"><div style="max-width:600px;">' +
			'<p style="margin:0 0 0.75rem;' + TEXT + '">' + esc(first ? 'Hi ' + first + ',' : 'Hi,') + '</p>' +
			'<p style="margin:0 0 0.75rem;' + TEXT + '">' + esc(intro) + '</p>' +
			lines.map(l => '<p style="margin:0 0 0.3rem;' + TEXT + 'font-weight:600;">' + esc(l) + '</p>').join('') +
			'<div style="margin-top:0.9rem;">' + btn(url) + '</div>' +
			'<p style="margin:1.25rem 0 0;' + TEXT + 'color:#6b7280;font-size:12px;">The form lists all these days, already filled in from your worksheet. Choose the type and add the reason once, and click Save. You can still give one day different details.</p>' +
			'</div></td></tr></table>';
		const text = [first ? 'Hi ' + first + ',' : 'Hi,', '', intro, '', ...lines, '', 'Fill in leave details: ' + url].join('\n');
		return { subject, html, text };
	}
	const blocks = entries.map(e => {
		const date = String(e.date).slice(0, 10);
		const url = formUrl(baseUrl, e.id);
		const button = '<a href="' + esc(url) + '" style="display:inline-block;margin:0 0 6px;padding:9px 16px;border-radius:6px;background:#003366;' +
			'color:#ffffff;text-decoration:none;font-family:Segoe UI,Arial,sans-serif;font-size:14px;font-weight:600;">Fill in leave details</a>';
		return {
			html: '<p style="margin:1rem 0 0.4rem;' + TEXT + 'font-weight:600;">' + esc(fmtLongDate(date)) + '</p>' + button,
			text: fmtLongDate(date) + '\n  Fill in leave details: ' + url
		};
	});
	const html = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;">' +
		'<tr><td style="padding:16px;background:#ffffff;' + TEXT + '"><div style="max-width:600px;">' +
		'<p style="margin:0 0 0.75rem;' + TEXT + '">' + esc(first ? 'Hi ' + first + ',' : 'Hi,') + '</p>' +
		'<p style="margin:0 0 0.75rem;' + TEXT + '">' + esc(intro) + '</p>' +
		blocks.map(b => b.html).join('') +
		'<p style="margin:1.25rem 0 0;' + TEXT + 'color:#6b7280;font-size:12px;">The form opens already filled in from your worksheet. Check it, add the reason, and click Save. You can open it again later to make changes.</p>' +
		'</div></td></tr></table>';
	const text = [first ? 'Hi ' + first + ',' : 'Hi,', '', intro, '', blocks.map(b => b.text).join('\n\n')].join('\n');
	return { subject, html, text };
}

/**
 * Emails each linked person about leave still waiting for details. Whenever a sync finds new days,
 * one email goes straight away listing every waiting day (new and older). With `reminders` (the
 * morning cron only, so they arrive at the same time each day), a daily reminder lists every waiting
 * day until all are filled in; an email already sent that day counts as its reminder.
 */
// The email typed in Worksheet sync, else the one in the person's profile.
const LINKS_SQL = "SELECT l.user_id, COALESCE(NULLIF(l.email, ''), p.email) AS email, p.name, p.leave_entitlements FROM worksheet_links l JOIN leave_profiles p ON p.id = l.user_id";
async function sendTypeQuestions(pool, baseUrl, onlyUserId, { reminders = false, force = false } = {}) {
	if (!emailConfigured()) return [];
	const today = todayIso();
	const [links] = onlyUserId
		? await pool.query(LINKS_SQL + ' WHERE l.user_id = ?', [onlyUserId])
		: await pool.query(LINKS_SQL);
	const results = [];
	for (const link of links) {
		if (!link.email) continue; // no email in Worksheet sync or in their profile yet
		const [pending] = await pool.query(
			"SELECT e.id, e.user_id, e.`date`, e.full_or_half, r.asked_on, r.reminded_on FROM leave_entries e " +
			"LEFT JOIN leave_type_requests r ON r.entry_id = e.id WHERE e.user_id = ? AND e.type = 'pending' " +
			// never ask about a day already entered by hand in the app
			"AND NOT EXISTS (SELECT 1 FROM leave_entries m WHERE m.user_id = e.user_id AND m.`date` = e.`date` AND m.id NOT LIKE 'ws\\_%') ORDER BY e.`date`",
			[link.user_id]);
		if (!pending.length) continue;
		const fresh = pending.filter(e => !e.asked_on);
		const due = reminders && pending.some(e => e.asked_on && String(e.asked_on).slice(0, 10) < today &&
			(!e.reminded_on || String(e.reminded_on).slice(0, 10) < today));
		// New days found → one email listing every day still waiting (new and older ones).
		// Otherwise, the morning run sends the daily reminder, also listing every waiting day.
		// force (admin clicked Sync now): always send one email listing every waiting day.
		if (!fresh.length && !due && !force) continue;
		const reminder = !fresh.length && !force;
		const mail = buildQuestionEmail(link.name, pending, baseUrl, link.leave_entitlements, reminder);
		try {
			await getTransporter().sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to: link.email, ...mail });
			for (const e of pending) {
				if (!e.asked_on) await pool.query('INSERT INTO leave_type_requests (entry_id, user_id, asked_on) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE asked_on = VALUES(asked_on)', [e.id, link.user_id, today]);
				else await pool.query('UPDATE leave_type_requests SET reminded_on = ? WHERE entry_id = ?', [today, e.id]); // counts as today's reminder
			}
			results.push({ user_id: link.user_id, email: link.email, status: 'sent', days: pending.length, newDays: fresh.length, reminder });
		} catch (err) {
			results.push({ user_id: link.user_id, email: link.email, status: 'failed', reason: err.message, reminder });
		}
	}
	return results;
}

/** Link clicked in the email: saves the chosen type. Returns a small HTML page. */
async function chooseType(pool, { e, t, s }) {
	const page = (title, body, ok) => '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title></head>' +
		'<body style="margin:0;background:#f3f6fa;font-family:Segoe UI,Arial,sans-serif;color:#1f2937;">' +
		'<div style="max-width:440px;margin:12vh auto;background:#fff;border-radius:10px;padding:28px;box-shadow:0 2px 12px rgba(0,0,0,.08);text-align:center;">' +
		'<div style="font-size:40px;">' + (ok ? '✅' : '⚠️') + '</div><h2 style="color:#003366;margin:8px 0 12px;">' + esc(title) + '</h2><p>' + body + '</p></div></body></html>';
	if (!e || !TYPE_LABELS[t] || !verify(String(e), String(t), s)) {
		return page('Link not valid', 'This link is incomplete or has been changed. Please use the buttons in your email.', false);
	}
	const [[entry]] = await pool.query('SELECT id, `date`, user_id FROM leave_entries WHERE id = ?', [e]);
	if (!entry) return page('Leave not found', 'This leave day is no longer in Leave Logs. It may have been removed from your worksheet.', false);
	await pool.query('UPDATE leave_entries SET type = ? WHERE id = ?', [t, e]);
	await pool.query('DELETE FROM leave_type_requests WHERE entry_id = ?', [e]);
	return page('Saved', 'Saved: <strong>' + esc(TYPE_LABELS[t]) + ' Leave</strong> for ' + esc(fmtLongDate(String(entry.date).slice(0, 10))) +
		'.<br><br>You can close this page. To change it, click a different button in the email.', true);
}

// ── Leave details form (opened from the email) ──
const formUrl = (baseUrl, id) => baseUrl + '/api/leave-type/form?e=' + encodeURIComponent(id) + '&s=' + sign(id, 'form');

function shell(title, inner) {
	return '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title>' +
		'<style>body{margin:0;background:#f3f6fa;font-family:Segoe UI,Arial,sans-serif;color:#1f2937}.card{max-width:520px;margin:6vh auto;background:#fff;border-radius:10px;padding:24px 26px;box-shadow:0 2px 12px rgba(0,0,0,.08)}' +
		'h2{color:#003366;margin:0 0 4px}.sub{color:#6b7280;font-size:14px;margin:0 0 18px}label{display:block;font-weight:600;color:#003366;margin:14px 0 6px;font-size:14px}' +
		'select,input,textarea{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #cbd5e1;border-radius:6px;font:inherit;font-size:14px}textarea{resize:vertical}' +
		'.cover{display:grid;grid-template-columns:1.3fr 1fr auto;gap:6px;margin-bottom:6px}.cover .times{grid-column:1/3;display:none;grid-template-columns:1fr 1fr;gap:6px}.cover.time .times{display:grid}' +
		'.x{border:0;background:none;color:#b91c1c;font-size:18px;cursor:pointer;padding:0 6px}.ghost{border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:6px 10px;cursor:pointer;font:inherit;font-size:13px}' +
		'.save{margin-top:20px;width:100%;padding:11px;border:0;border-radius:6px;background:#003366;color:#fff;font:inherit;font-weight:600;font-size:15px;cursor:pointer}.save:disabled{opacity:.6}' +
		'.done{text-align:center;padding:12px 0 4px}.done h2{margin:14px 0 8px}.done .sum{font-weight:600;color:#1f2937;margin:0 0 12px}.done .sub{margin:0}' +
		'.tick{width:84px;height:84px;margin:0 auto}.tick svg{width:84px;height:84px}.tick circle{fill:#16a34a;stroke:none;transform-origin:center;animation:pop .35s ease-out}' +
		'.tick path{fill:none;stroke:#fff;stroke-width:4.5;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:40;stroke-dashoffset:40;animation:draw .4s .3s ease-out forwards}' +
		'@keyframes pop{from{transform:scale(.4);opacity:0}to{transform:scale(1);opacity:1}}@keyframes draw{to{stroke-dashoffset:0}}' +
		'.msg{margin-top:14px;padding:10px 12px;border-radius:6px;font-size:14px;display:none}.msg.ok{display:block;background:#dcfce7;color:#166534}.msg.err{display:block;background:#fee2e2;color:#991b1b}</style>' +
		'</head><body><div class="card">' + inner + '</div></body></html>';
}

function yearFor(entitlements, date) {
	const years = parseJson(entitlements, []).filter(y => y && y.from && y.to)
		.sort((a, b) => String(a.from).localeCompare(String(b.from)));
	let idx = -1;
	years.forEach((y, i) => { if (String(y.from).slice(0, 10) <= date && date <= String(y.to).slice(0, 10)) idx = i; });
	return idx < 0 ? null : { year: years[idx], prev: years[idx - 1] || null };
}

/** Days left of a type in the leave year of `date` (null = no limit / unknown). */
async function daysLeft(pool, userId, entitlements, date, type, excludeId) {
	if (type !== 'annual' && type !== 'casual') return null;
	const found = yearFor(entitlements, date);
	if (!found) return null;
	const { year, prev } = found;
	const allowance = type === 'annual'
		? Number(year.annual || 0) + Number((prev && prev.carry_annual) || 0) - Number(year.carry_annual || 0)
		: Number(year.casual != null ? year.casual : year.casualDays) || 0;
	const [rows] = await pool.query(
		"SELECT full_or_half FROM leave_entries WHERE user_id = ? AND type = ? AND id <> ? AND full_or_half <> 'covered' AND `date` BETWEEN ? AND ?",
		[userId, type, excludeId, String(year.from).slice(0, 10), String(year.to).slice(0, 10)]);
	const used = rows.reduce((s, r) => s + (r.full_or_half === 'full' ? 1 : 0.5), 0);
	return Math.max(0, allowance - used);
}

async function loadFormEntry(pool, e, s) {
	if (!e || !verify(String(e), 'form', s)) return { error: 'This link is incomplete or has been changed. Please use the button in your email.' };
	const [[entry]] = await pool.query(
		'SELECT e.id, e.user_id, e.type, e.`date`, e.full_or_half, e.notes, e.cover_details, p.name, p.leave_entitlements ' +
		'FROM leave_entries e JOIN leave_profiles p ON p.id = e.user_id WHERE e.id = ?', [e]);
	if (!entry) return { error: 'This leave day is no longer in Leave Logs. It may have been removed from your worksheet.' };
	entry.date = String(entry.date).slice(0, 10);
	entry.covers = parseJson(entry.cover_details, []);
	return { entry };
}

/** GET: the form, filled in from the worksheet (or the person's earlier answer). */
async function renderForm(pool, { e, s }) {
	const { entry, error } = await loadFormEntry(pool, e, s);
	if (error) return shell('Link not valid', '<h2>⚠️ Link not valid</h2><p>' + esc(error) + '</p>');
	const types = allowedTypes(entry.leave_entitlements, entry.date);
	// Every type is listed. Types not allowed this leave year are always disabled; used-up types are
	// disabled for full/half days (the page re-enables them for Covered, which uses no balance).
	const opts = [];
	for (const t of ['annual', 'casual', 'study', 'other']) {
		const allowed = types.includes(t);
		const left = allowed ? await daysLeft(pool, entry.user_id, entry.leave_entitlements, entry.date, t, entry.id) : null;
		const label = TYPE_LABELS[t] + ' Leave' + (!allowed ? ' (not available)'
			: left != null ? ' (' + left + ' day' + (left === 1 ? '' : 's') + ' left)' : '');
		const attrs = !allowed ? ' disabled data-off="always"' : left != null ? ' data-left="' + left + '"' : '';
		opts.push('<option value="' + t + '"' + attrs + (allowed && entry.type === t ? ' selected' : '') + '>' + esc(label) + '</option>');
	}
	const first = String(entry.name || '').trim().split(/\s+/)[0];
	const fh = entry.full_or_half;
	const data = JSON.stringify({ e: entry.id, s, covers: entry.covers }).replace(/</g, '\\u003c');
	return shell('Leave details', '<h2>Leave details</h2><p class="sub">' + esc((first ? first + ', ' : '') + fmtLongDate(entry.date)) + '</p>' +
		'<form id="f">' +
		'<label for="type">Type</label><select id="type" required>' + '<option value="" disabled' + (entry.type === 'pending' ? ' selected' : '') + '>Choose the leave type…</option>' + opts.join('') + '</select>' +
		'<label for="fh">Full / Half / Covered</label><select id="fh">' +
		['full', 'half', 'covered'].map(v => '<option value="' + v + '"' + (fh === v ? ' selected' : '') + '>' + { full: 'Full day', half: 'Half day', covered: 'Covered' }[v] + '</option>').join('') + '</select>' +
		'<div id="coverBox"><label>Covered by <span style="font-weight:400;color:#6b7280;">(days you worked to cover this leave)</span></label><div id="covers"></div>' +
		'<button type="button" class="ghost" id="addCover">+ Add a cover day</button></div>' +
		'<label for="reason">Reason for leave</label><textarea id="reason" rows="3" maxlength="1000" placeholder="e.g. Medical appointment, family matter, personal work">' + esc(entry.notes || '') + '</textarea>' +
		'<button type="submit" class="save" id="save">Save</button><div class="msg" id="msg"></div></form>' +
		'<script>(function(){var D=' + data + ';var box=document.getElementById("covers");' +
		'function row(c){c=c||{kind:"full"};var d=document.createElement("div");d.className="cover"+(c.kind==="time"?" time":"");' +
		'd.innerHTML=\'<input type="date" class="cd"><select class="ck"><option value="full">Full day</option><option value="half">Half day</option><option value="time">Specific time</option></select><button type="button" class="x" title="Remove">×</button><div class="times"><input type="time" class="cf"><input type="time" class="ct"></div>\';' +
		'd.querySelector(".cd").value=c.date||"";d.querySelector(".ck").value=c.kind||"full";d.querySelector(".cf").value=c.from||"";d.querySelector(".ct").value=c.to||"";' +
		'd.querySelector(".ck").onchange=function(){d.className="cover"+(this.value==="time"?" time":"");};d.querySelector(".x").onclick=function(){d.remove();};box.appendChild(d);}' +
		'(D.covers&&D.covers.length?D.covers:[null]).forEach(row);document.getElementById("addCover").onclick=function(){row();};' +
		'var fh=document.getElementById("fh");var typeSel=document.getElementById("type");' +
		'function sync(){var cov=fh.value==="covered",need=fh.value==="half"?0.5:1;document.getElementById("coverBox").style.display=cov?"":"none";' +
		'[].forEach.call(typeSel.options,function(o){if(!o.value||o.getAttribute("data-off")==="always")return;var l=o.getAttribute("data-left");' +
		'o.disabled=!cov&&l!==null&&Number(l)<need;});if(typeSel.selectedOptions[0]&&typeSel.selectedOptions[0].disabled)typeSel.value="";}fh.onchange=sync;sync();' +
		'document.getElementById("f").onsubmit=function(ev){ev.preventDefault();var msg=document.getElementById("msg"),btn=document.getElementById("save");' +
		'var covers=[].map.call(box.querySelectorAll(".cover"),function(d){var k=d.querySelector(".ck").value;var c={date:d.querySelector(".cd").value,kind:k};if(k==="time"){c.from=d.querySelector(".cf").value;c.to=d.querySelector(".ct").value;}return c;}).filter(function(c){return c.date;});' +
		'btn.disabled=true;msg.className="msg";fetch("save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({e:D.e,s:D.s,type:document.getElementById("type").value,full_or_half:fh.value,covers:covers,reason:document.getElementById("reason").value})})' +
		'.then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j};});}).then(function(x){if(!x.ok){msg.textContent=x.j.message;msg.className="msg err";btn.disabled=false;return;}' +
		// Saved: swap the form for a thank-you screen with a done mark.
		'var card=document.querySelector(".card");card.innerHTML=\'<div class="done"><div class="tick"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="24"/><path d="M15 27l7 7 15-16"/></svg></div><h2>Thank you for your response</h2><p class="sum"></p><p class="sub">Your leave details are saved in Leave Logs. You can close this page. To make changes, open the link in your email again.</p></div>\';' +
		'card.querySelector(".sum").textContent=x.j.summary||x.j.message;})' +
		'.catch(function(){msg.textContent="Could not save. Check your connection and try again.";msg.className="msg err";btn.disabled=false;});};})();</script>');
}

/** POST from the form: validates and saves type, full/half/covered, cover days and reason. */
async function saveForm(pool, body) {
	const fail = message => ({ status: 400, json: { message } });
	const { entry, error } = await loadFormEntry(pool, body && body.e, body && body.s);
	if (error) return fail(error);
	const type = String(body.type || '');
	const types = allowedTypes(entry.leave_entitlements, entry.date);
	if (!types.includes(type)) return fail('Choose the leave type.');
	const fh = String(body.full_or_half || '');
	if (!['full', 'half', 'covered'].includes(fh)) return fail('Choose full day, half day or covered.');
	let covers = [];
	if (fh === 'covered') {
		covers = (Array.isArray(body.covers) ? body.covers : []).map(c => ({
			date: String(c && c.date || '').slice(0, 10), kind: ['full', 'half', 'time'].includes(c && c.kind) ? c.kind : 'full',
			from: String(c && c.from || ''), to: String(c && c.to || '')
		})).filter(c => /^\d{4}-\d{2}-\d{2}$/.test(c.date)).map(c => c.kind === 'time' ? c : { date: c.date, kind: c.kind });
		if (!covers.length) return fail('Add at least one day you worked to cover this leave.');
		if (covers.some(c => c.kind === 'time' && !(c.from && c.to && c.from < c.to))) return fail('For a specific time, enter a start time before the end time.');
	} else {
		const left = await daysLeft(pool, entry.user_id, entry.leave_entitlements, entry.date, type, entry.id);
		const need = fh === 'full' ? 1 : 0.5;
		if (left != null && need > left + 1e-9) return fail(TYPE_LABELS[type] + ' leave: only ' + left + ' day' + (left === 1 ? '' : 's') + ' left this leave year.');
	}
	const reason = String(body.reason || '').trim().slice(0, 1000);
	await pool.query('UPDATE leave_entries SET type = ?, full_or_half = ?, cover_details = ?, notes = ? WHERE id = ?',
		[type, fh, JSON.stringify(covers), reason || null, entry.id]);
	await pool.query('DELETE FROM leave_type_requests WHERE entry_id = ?', [entry.id]);
	return { status: 200, json: {
		message: 'Saved: ' + TYPE_LABELS[type] + ' Leave, ' + { full: 'full day', half: 'half day', covered: 'covered' }[fh] +
			', for ' + fmtLongDate(entry.date) + '.',
		summary: TYPE_LABELS[type] + ' Leave · ' + { full: 'Full Day', half: 'Half Day', covered: 'Covered' }[fh] + ' · ' + fmtLongDate(entry.date)
	} };
}

// ── One form for several leave days ──
const bulkUrl = (baseUrl, userId) => baseUrl + '/api/leave-type/bulk?u=' + encodeURIComponent(userId) + '&s=' + sign(userId, 'bulk');
const FH_LABELS = { full: 'Full day', half: 'Half day', covered: 'Covered' };
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function fmtShortDate(iso) {
	const d = new Date(iso + 'T00:00:00Z');
	return SHORT_DAYS[d.getUTCDay()] + ', ' + pad(d.getUTCDate()) + ' ' + LONG_MONTHS[d.getUTCMonth()].slice(0, 3) + ' ' + d.getUTCFullYear();
}
function fmt12(t) {
	const p = String(t || '').split(':'); const hh = Number(p[0]);
	return Number.isNaN(hh) ? '?' : pad(hh % 12 || 12) + ':' + pad(Number(p[1]) || 0) + ' ' + (hh < 12 ? 'AM' : 'PM');
}
function coverText(c) {
	return fmtShortDate(c.date) + ' · ' + (c.kind === 'time' ? fmt12(c.from) + ' – ' + fmt12(c.to) : c.kind === 'half' ? 'Half day' : 'Full day');
}
/** "01 – 05 December 2026", "28 December 2026 – 02 January 2027" */
function fmtRange(dates) {
	const a = dates[0], b = dates[dates.length - 1];
	if (a === b) return fmtLongDate(a).split(', ')[1];
	const da = new Date(a + 'T00:00:00Z'), db = new Date(b + 'T00:00:00Z');
	const long = d => pad(d.getUTCDate()) + ' ' + LONG_MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
	if (da.getUTCFullYear() === db.getUTCFullYear() && da.getUTCMonth() === db.getUTCMonth()) return pad(da.getUTCDate()) + ' – ' + long(db);
	return long(da) + ' – ' + long(db);
}

async function loadBulk(pool, u, s) {
	if (!u || !verify(String(u), 'bulk', s)) return { error: 'This link is incomplete or has been changed. Please use the button in your email.' };
	const [[profile]] = await pool.query('SELECT id, name, leave_entitlements FROM leave_profiles WHERE id = ?', [u]);
	if (!profile) return { error: 'This employee is no longer in Leave Logs.' };
	const [rows] = await pool.query(
		"SELECT e.id, e.`date`, e.full_or_half, e.cover_details FROM leave_entries e WHERE e.user_id = ? AND e.type = 'pending' AND e.id LIKE 'ws\\_%' " +
		"AND NOT EXISTS (SELECT 1 FROM leave_entries m WHERE m.user_id = e.user_id AND m.`date` = e.`date` AND m.id NOT LIKE 'ws\\_%') ORDER BY e.`date`", [u]);
	const days = rows.map(r => {
		const date = String(r.date).slice(0, 10);
		const found = yearFor(profile.leave_entitlements, date);
		return { id: r.id, date, fh: r.full_or_half, covers: parseJson(r.cover_details, []), year: found ? String(found.year.from).slice(0, 10) : '',
			types: allowedTypes(profile.leave_entitlements, date) };
	});
	return { profile, days };
}

const doneScreen = (title, summary, note) => '<div class="done"><div class="tick"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="24"/><path d="M15 27l7 7 15-16"/></svg></div>' +
	'<h2>' + esc(title) + '</h2>' + (summary ? '<p class="sum">' + esc(summary) + '</p>' : '') + '<p class="sub">' + esc(note) + '</p></div>';

/** Browser script for the multi-day form. Pick a leave type first, then its dates; the balance line
 * counts days left as dates are ticked. Types are disabled only when they can't be used at all. */
function bulkClient() {
	var D = window.__D, groupsBox = document.getElementById('groups');
	var LABEL = { annual: 'Annual', casual: 'Casual', study: 'Study', other: 'Additional' };
	var years = D.days.map(function (d) { return d.year; }).filter(function (y, i, a) { return a.indexOf(y) === i; });
	function dayById(id) { for (var i = 0; i < D.days.length; i++) if (D.days[i].id === id) return D.days[i]; }
	function groups() { return [].slice.call(groupsBox.querySelectorAll('.g')); }
	function plural(n) { return n + ' day' + (n === 1 ? '' : 's'); }
	function leftOf(t, y) { var l = D.left[t] && D.left[t][y]; return l === null || l === undefined ? null : l; }
	function picked(g) {
		return [].slice.call(g.querySelectorAll('.dchk:checked')).map(function (c) {
			return { id: c.getAttribute('data-id'), full_or_half: c.closest('.day').querySelector('.dfh').value };
		});
	}
	// A type can't be used at all if no waiting day allows it, or it has no days left and no day can be covered.
	function unusable(t) {
		return !D.days.some(function (d) { return d.types.indexOf(t) >= 0 && (d.cover || leftOf(t, d.year) === null || leftOf(t, d.year) > 0); });
	}
	function addGroup(checkAll) {
		var g = document.createElement('div');
		g.className = 'g';
		var opts = '<option value="" disabled selected>Choose the leave type…</option>' + ['annual', 'casual', 'study', 'other'].map(function (t) {
			var none = !D.days.some(function (d) { return d.types.indexOf(t) >= 0; });
			var off = none || unusable(t);
			var l = years.length === 1 ? leftOf(t, years[0]) : null;
			var note = none ? ' (not available)' : l !== null ? ' (' + plural(l) + ' left)' : '';
			return '<option value="' + t + '"' + (off ? ' disabled' : '') + '>' + LABEL[t] + ' Leave' + note + '</option>';
		}).join('');
		g.innerHTML = '<div class="gh"><select class="gt">' + opts + '</select><button type="button" class="gx" title="Remove this leave type">×</button></div>' +
			'<div class="gl">Dates</div><div class="gd">' + D.days.map(function (d) {
				return '<div class="day" data-id="' + d.id + '"><label class="chk"><input type="checkbox" class="dchk" data-id="' + d.id + '"' + (checkAll ? ' checked' : '') + '> ' + d.label + '<span class="na"></span></label>' +
					'<select class="dfh"><option value="full">Full day</option><option value="half">Half day</option>' + (d.cover ? '<option value="covered">Covered</option>' : '') + '</select>' +
					(d.cover ? '<div class="cv">Covered by: ' + d.cover + '</div>' : '') + '</div>';
			}).join('') + '</div><div class="gb"></div>' +
			'<div class="gl">Reason for leave</div><textarea class="gr" rows="2" maxlength="1000" placeholder="e.g. Annual leave – USA trip"></textarea>';
		g.querySelectorAll('.day').forEach(function (row) { row.querySelector('.dfh').value = dayById(row.getAttribute('data-id')).fh; });
		g.addEventListener('change', refresh);
		g.querySelector('.gx').onclick = function () { g.remove(); refresh(); };
		groupsBox.appendChild(g);
		refresh();
	}
	function need(g) { // balance days a group uses per leave year (covered days use none)
		var out = {};
		picked(g).forEach(function (p) {
			var n = p.full_or_half === 'full' ? 1 : p.full_or_half === 'half' ? 0.5 : 0, y = dayById(p.id).year;
			out[y] = (out[y] || 0) + n;
		});
		return out;
	}
	var problem = '';
	function refresh() {
		var gs = groups(), owner = {};
		problem = '';
		// Days the chosen type can't be used on are unticked and locked.
		gs.forEach(function (g) {
			var t = g.querySelector('.gt').value;
			g.querySelectorAll('.day').forEach(function (row) {
				var no = !!t && dayById(row.getAttribute('data-id')).types.indexOf(t) < 0, c = row.querySelector('.dchk');
				if (no) c.checked = false;
				c.disabled = no;
				row.querySelector('.na').textContent = no ? ' (' + LABEL[t] + ' not available)' : '';
			});
		});
		gs.forEach(function (g) { picked(g).forEach(function (p) { if (!owner[p.id]) owner[p.id] = g; }); });
		gs.forEach(function (g) {
			g.querySelector('.gx').style.visibility = gs.length > 1 ? 'visible' : 'hidden';
			// A day ticked in another group is hidden here; each day belongs to one leave type.
			g.querySelectorAll('.day').forEach(function (row) {
				var id = row.getAttribute('data-id'), mine = owner[id] === g || !owner[id];
				row.style.display = mine ? '' : 'none';
				var on = row.querySelector('.dchk').checked;
				row.querySelector('.dfh').disabled = !on;
				row.classList.toggle('off', !on);
			});
			// Balance line: days left of this type against what all groups of this type have ticked.
			var t = g.querySelector('.gt').value, box = g.querySelector('.gb'), text = '', over = false;
			if (!t && picked(g).length) problem = problem || 'Choose the leave type for the ticked days.';
			if (t && D.left[t]) {
				var total = {};
				gs.forEach(function (o) { if (o.querySelector('.gt').value === t) { var n = need(o); for (var y in n) total[y] = (total[y] || 0) + n[y]; } });
				var ys = years.filter(function (y) { return leftOf(t, y) !== null; });
				text = ys.map(function (y) {
					var l = leftOf(t, y), n = total[y] || 0;
					if (n > l + 1e-9) over = true;
					return LABEL[t] + ' Leave: ' + plural(l) + ' left · ' + plural(n) + ' chosen';
				}).join('<br>');
				if (over) {
					text += '<br>Too many days chosen. Untick some, mark them Half day or Covered, or add another leave type for them.';
					problem = problem || 'Too many ' + LABEL[t] + ' Leave days chosen.';
				}
			}
			box.innerHTML = text;
			box.className = 'gb' + (over ? ' over' : '');
		});
		var assigned = Object.keys(owner).length;
		document.getElementById('count').textContent = assigned + ' of ' + D.days.length + ' day' + (D.days.length === 1 ? '' : 's') + ' chosen' +
			(assigned < D.days.length ? ' · the rest stay waiting' : '');
		document.getElementById('addGroup').style.display = assigned < D.days.length ? '' : 'none';
	}
	document.getElementById('addGroup').onclick = function () { addGroup(false); };
	addGroup(D.days.length === 1);
	document.getElementById('f').onsubmit = function (ev) {
		ev.preventDefault();
		var msg = document.getElementById('msg'), btn = document.getElementById('save');
		var body = groups().map(function (g) { return { type: g.querySelector('.gt').value, reason: g.querySelector('.gr').value, days: picked(g) }; })
			.filter(function (x) { return x.days.length; });
		var err = problem || (!body.length ? 'Choose a leave type and tick its dates.' : '');
		if (err) { msg.textContent = err; msg.className = 'msg err'; return; }
		btn.disabled = true; msg.className = 'msg';
		fetch('save-bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ u: D.u, s: D.s, groups: body }) })
			.then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
			.then(function (x) {
				if (!x.ok) { msg.textContent = x.j.message; msg.className = 'msg err'; btn.disabled = false; return; }
				var card = document.querySelector('.card');
				card.innerHTML = '<div class="done"><div class="tick"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="24"/><path d="M15 27l7 7 15-16"/></svg></div>' +
					'<h2>Thank you for your response</h2><p class="sum" style="white-space:pre-line"></p><p class="sub"></p></div>';
				card.querySelector('.sum').textContent = x.j.summary;
				card.querySelector('.sub').textContent = x.j.note;
			})
			.catch(function () { msg.textContent = 'Could not save. Check your connection and try again.'; msg.className = 'msg err'; btn.disabled = false; });
	};
}

/** GET: all of the person's leave days still waiting for details, in one form. Days can be split
 * across leave types: each group has its own type, dates and reason. */
async function renderBulkForm(pool, { u, s }) {
	const { profile, days, error } = await loadBulk(pool, u, s);
	if (error) return shell('Link not valid', '<h2>⚠️ Link not valid</h2><p>' + esc(error) + '</p>');
	if (!days.length) return shell('All done', doneScreen('All done', '', 'There are no leave days waiting for details. You can close this page.'));
	// Days left per type, per leave year (only Annual and Casual have limits).
	const left = {};
	for (const t of ['annual', 'casual']) {
		left[t] = {};
		for (const d of days) if (!(d.year in left[t])) left[t][d.year] = await daysLeft(pool, profile.id, profile.leave_entitlements, d.date, t, '');
	}
	const years = [...new Set(days.map(d => d.year))];
	const leftNote = ['annual', 'casual'].filter(t => years.length === 1 && left[t][years[0]] != null && days.some(d => d.types.includes(t)))
		.map(t => TYPE_LABELS[t] + ': ' + left[t][years[0]] + ' day' + (left[t][years[0]] === 1 ? '' : 's') + ' left').join(' · ');
	const first = String(profile.name || '').trim().split(/\s+/)[0];
	const data = JSON.stringify({ u: profile.id, s, left, days: days.map(d => ({
		id: d.id, label: esc(fmtShortDate(d.date)), fh: d.fh, year: d.year, types: d.types,
		cover: d.covers.length ? esc(d.covers.map(coverText).join('; ')) : ''
	})) }).replace(/</g, '\\u003c');
	return shell('Leave details', '<h2>Leave details</h2><p class="sub">' + esc((first ? first + ', ' : '') + days.length + ' leave day' + (days.length === 1 ? '' : 's') +
		' · ' + fmtRange(days.map(d => d.date))) + (leftNote ? '<br>' + esc(leftNote) : '') + '</p><form id="f">' +
		'<div id="groups"></div>' +
		'<button type="button" class="ghost" id="addGroup">+ Add another leave type</button> <span class="cnt" id="count"></span>' +
		'<button type="submit" class="save" id="save">Save</button><div class="msg" id="msg"></div></form>' +
		'<style>.g{border:1px solid #e5e7eb;border-radius:10px;padding:12px 14px;margin-bottom:12px;background:#fbfcfe}.gh{display:flex;gap:8px;align-items:center}.gh select{flex:1;font-weight:600}' +
		'.gx{border:0;background:none;color:#b91c1c;font-size:22px;cursor:pointer;padding:0 4px;line-height:1}.gl{font-weight:600;color:#003366;font-size:13px;margin:12px 0 6px}' +
		'.gd{border:1px solid #e5e7eb;border-radius:8px;padding:2px 12px;background:#fff}.day{display:grid;grid-template-columns:1fr 120px;gap:4px 10px;align-items:center;padding:8px 0;border-bottom:1px solid #f1f5f9}' +
		'.day:last-child{border-bottom:0}.chk{display:flex;align-items:center;gap:8px;margin:0;color:#1f2937;font-weight:600}.chk input{width:auto;margin:0}.day .cv{grid-column:1/3;font-size:12px;color:#6b7280}' +
		'.na{font-weight:400;font-size:12px;color:#9ca3af}.gb{font-size:13px;color:#166534;margin-top:8px}.gb:empty{display:none}.gb.over{color:#b91c1c}' +
		'.day.off .chk{color:#9ca3af}.cnt{font-size:13px;color:#6b7280;margin-left:6px}.ghost{margin-top:2px}</style>' +
		'<script>window.__D=' + data + ';</script><script>(' + bulkClient.toString() + ')();</script>');
}

/** POST from the multi-day form: groups of days, each with one type and reason; each day keeps its own full/half/covered. */
async function saveBulkForm(pool, body) {
	const fail = message => ({ status: 400, json: { message } });
	const { profile, days, error } = await loadBulk(pool, body && body.u, body && body.s);
	if (error) return fail(error);
	const byId = new Map(days.map(d => [d.id, d]));
	const rawGroups = Array.isArray(body.groups) ? body.groups : [{ type: body.type, reason: body.reason, days: body.days }];
	const groups = rawGroups.map(g => ({
		type: String(g && g.type || ''), reason: String(g && g.reason || '').trim().slice(0, 1000) || null,
		picked: (Array.isArray(g && g.days) ? g.days : []).map(x => ({ day: byId.get(String(x && x.id)), fh: String(x && x.full_or_half || '') }))
	})).filter(g => g.picked.length);
	if (!groups.length) return fail('Tick at least one day.');
	const seen = new Set();
	for (const g of groups) {
		if (g.picked.some(p => !p.day)) return fail('Some of these days were already filled in or removed. Reload the page and try again.');
		if (!TYPE_LABELS[g.type]) return fail('Choose the leave type for each group of days.');
		for (const p of g.picked) {
			if (seen.has(p.day.id)) return fail(fmtLongDate(p.day.date) + ' is ticked under more than one leave type.');
			seen.add(p.day.id);
			if (!['full', 'half', 'covered'].includes(p.fh) || (p.fh === 'covered' && !p.day.covers.length)) return fail('Choose full day or half day for ' + fmtLongDate(p.day.date) + '.');
			if (!p.day.types.includes(g.type)) return fail(TYPE_LABELS[g.type] + ' leave is not available on ' + fmtLongDate(p.day.date) + '.');
		}
	}
	// Balance per type and leave year, across all groups (covered days use none).
	const need = {};
	groups.forEach(g => g.picked.forEach(p => {
		if (p.fh === 'covered') return;
		const k = g.type + '|' + p.day.year;
		need[k] = need[k] || { type: g.type, n: 0, date: p.day.date };
		need[k].n += p.fh === 'full' ? 1 : 0.5;
	}));
	for (const k of Object.keys(need)) {
		const { type, n, date } = need[k];
		const l = await daysLeft(pool, profile.id, profile.leave_entitlements, date, type, '');
		if (l != null && n > l + 1e-9) return fail(TYPE_LABELS[type] + ' leave: only ' + l + ' day' + (l === 1 ? '' : 's') + ' left, but ' + n + ' chosen.');
	}
	for (const g of groups) for (const p of g.picked) {
		await pool.query('UPDATE leave_entries SET type = ?, full_or_half = ?, cover_details = ?, notes = ? WHERE id = ?',
			[g.type, p.fh, JSON.stringify(p.fh === 'covered' ? p.day.covers : []), g.reason, p.day.id]);
		await pool.query('DELETE FROM leave_type_requests WHERE entry_id = ?', [p.day.id]);
	}
	const lines = groups.map(g => {
		const total = g.picked.reduce((s, p) => s + (p.fh === 'half' ? 0.5 : 1), 0);
		return TYPE_LABELS[g.type] + ' Leave · ' + total + ' day' + (total === 1 ? '' : 's') + ' · ' + fmtRange(g.picked.map(p => p.day.date).sort());
	});
	const rest = days.length - seen.size;
	return { status: 200, json: {
		message: 'Saved.',
		summary: lines.join('\n'),
		note: 'Your leave details are saved in Leave Logs. ' + (rest ? rest + ' day' + (rest === 1 ? ' is' : 's are') + ' still waiting: open the link in your email again to fill ' + (rest === 1 ? 'it' : 'them') + ' in.' : 'You can close this page.')
	} };
}

module.exports = { sheetId, hasGid, listTabs, matchTab, resolveSheet, entryId, renderBulkForm, saveBulkForm,  renderForm, saveForm,  ensureTables, syncOne, sendTypeQuestions, chooseType, readLeave, parseCsv, csvUrl };
