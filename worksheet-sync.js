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

async function fetchSheet(sheetUrl) {
	const res = await fetch(csvUrl(sheetUrl), { redirect: 'follow' });
	const type = res.headers.get('content-type') || '';
	if (!res.ok || !type.includes('text/csv')) {
		throw new Error('Could not read the worksheet. Check the link, and that it is shared as "Anyone with the link can view".');
	}
	return parseCsv(await res.text());
}

// ── Understanding rows ──
const isTime = s => /^\d{1,2}[.:]\d{2}\s*[AP]M$/i.test(String(s || '').trim());
// A cell starting with "Leave" or "Half day leave", but not "Leave cover…" (a covering day's task note).
const LEAVE_NOTE = /^\s*(half[ \t-]*day[ \t]+)?leave\b(?![ \t]*cover)/i;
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

/** Cover days written in a leave note. Returns { covers, unreadable }. */
function parseCovers(note, leaveIso) {
	const covers = [];
	const lines = String(note).split(/\n/).slice(0); // the first line is usually just "Leave"
	for (const line of lines) {
		const dates = [];
		for (const m of line.matchAll(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/g)) dates.push(m[1] + '-' + pad(m[2]) + '-' + pad(m[3]));
		for (const m of line.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/gi)) {
			dates.push(nearestYear(MONTHS[m[1].toLowerCase()], Number(m[2]), leaveIso));
		}
		const t = line.match(/(\d{1,2})[.:](\d{2})\s*([AP]M)\s*(?:-|–|to)\s*(\d{1,2})[.:](\d{2})\s*([AP]M)/i);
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
	let minDate = null, maxDate = null;
	for (const r of rows) {
		const m = String(r[0] || '').trim().match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
		if (!m) continue;
		const date = m[1] + '-' + pad(m[2]) + '-' + pad(m[3]);
		if (!minDate || date < minDate) minDate = date;
		if (!maxDate || date > maxDate) maxDate = date;
		const login = String(r[1] || '');
		const workTimes = [2, 3, 4, 5, 6].some(i => isTime(r[i])) || isTime(login);
		let note = null, half = false;
		if (LEAVE_NOTE.test(login)) { note = login; half = workTimes; }
		else {
			// "Leave" typed in another column (e.g. Task Description): a half day if the row has
			// work times, otherwise a full day.
			const cell = r.slice(2).find(c => LEAVE_NOTE.test(String(c || '')));
			if (cell) { note = String(cell); half = workTimes; }
		}
		if (!note) continue;
		if (/half/i.test(note.split('\n')[0])) half = true;
		const { covers, unreadable } = parseCovers(note, date);
		if (unreadable) problems.push(date + ': cover note not understood ("' + note.replace(/\s+/g, ' ').trim() + '")');
		leave.push({ date, half, covers, note: note.trim() });
	}
	return { leave, problems, minDate, maxDate };
}

// ── Syncing one person ──
const entryId = (userId, date) => 'ws_' + userId + '_' + date;

async function syncOne(pool, link, ensureLeaveTypes) {
	await ensureLeaveTypes();
	const rows = await fetchSheet(link.sheet_url);
	const { leave, problems, minDate, maxDate } = readLeave(rows);
	if (!minDate) throw new Error('No dated rows found. Is this the work-log tab (dates like 2026/01/02 in column A)?');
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
				cover_details: covers, extra_note: 'From worksheet'
			}]);
			added++;
		} else {
			const oldCovers = JSON.stringify(typeof old.cover_details === 'string' ? JSON.parse(old.cover_details || '[]') : (old.cover_details || []));
			if (old.full_or_half !== fullOrHalf || oldCovers !== covers) {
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
	const parts = [leave.length + ' leave day' + (leave.length === 1 ? '' : 's') + ' in sheet'];
	if (added) parts.push(added + ' added');
	if (updated) parts.push(updated + ' updated');
	if (removed) parts.push(removed + ' removed');
	if (skipped) parts.push(skipped + ' already in app');
	if (waiting) parts.push(waiting + ' waiting for type');
	const summary = parts.join(', ') + (problems.length ? '. Check: ' + problems.join('; ') : '');
	await pool.query('UPDATE worksheet_links SET last_sync_at = NOW(), last_result = ? WHERE user_id = ?', [summary, link.user_id]);
	return { user_id: link.user_id, added, updated, removed, skipped, waiting, problems, summary };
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
	const subject = (reminder ? 'Reminder: ' : '') + 'Which leave type? – ' +
		(many ? entries.length + ' leave days' : fmtLongDate(String(entries[0].date).slice(0, 10)));
	const intro = (reminder ? 'This is a reminder. ' : '') + 'Your worksheet shows the leave below. Please choose the leave type for ' +
		(many ? 'each day' : 'it') + '.';
	const TEXT = 'color:#1f2937;font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;';
	const blocks = entries.map(e => {
		const date = String(e.date).slice(0, 10);
		const types = allowedTypes(entitlements, date);
		const buttons = types.map(t => {
			const url = baseUrl + '/api/leave-type/choose?e=' + encodeURIComponent(e.id) + '&t=' + t + '&s=' + sign(e.id, t);
			return '<a href="' + esc(url) + '" style="display:inline-block;margin:0 6px 6px 0;padding:8px 14px;border-radius:6px;background:' +
				TYPE_COLORS[t] + ';color:#ffffff;text-decoration:none;font-family:Segoe UI,Arial,sans-serif;font-size:14px;font-weight:600;">' +
				esc(TYPE_LABELS[t]) + '</a>';
		}).join('');
		const textLinks = types.map(t => '  ' + TYPE_LABELS[t] + ': ' + baseUrl + '/api/leave-type/choose?e=' +
			encodeURIComponent(e.id) + '&t=' + t + '&s=' + sign(e.id, t)).join('\n');
		return {
			html: '<p style="margin:1rem 0 0.4rem;' + TEXT + 'font-weight:600;">' + esc(fmtLongDate(date) + ' (' + lengthLabel(e) + ')') + '</p>' + buttons,
			text: fmtLongDate(date) + ' (' + lengthLabel(e) + ')\n' + textLinks
		};
	});
	const html = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;">' +
		'<tr><td style="padding:16px;background:#ffffff;' + TEXT + '"><div style="max-width:600px;">' +
		'<p style="margin:0 0 0.75rem;' + TEXT + '">' + esc(first ? 'Hi ' + first + ',' : 'Hi,') + '</p>' +
		'<p style="margin:0 0 0.75rem;' + TEXT + '">' + esc(intro) + '</p>' +
		blocks.map(b => b.html).join('') +
		'<p style="margin:1.25rem 0 0;' + TEXT + 'color:#6b7280;font-size:12px;">Clicking a button saves your choice in Leave Logs. You can click a different one later to change it.</p>' +
		'</div></td></tr></table>';
	const text = [first ? 'Hi ' + first + ',' : 'Hi,', '', intro, '', blocks.map(b => b.text).join('\n\n')].join('\n');
	return { subject, html, text };
}

/** Emails each linked person about leave still waiting for a type: new ones once, then one reminder a day later. */
async function sendTypeQuestions(pool, baseUrl, onlyUserId) {
	if (!emailConfigured()) return [];
	const today = todayIso();
	const [links] = onlyUserId
		? await pool.query('SELECT l.user_id, l.email, p.name, p.leave_entitlements FROM worksheet_links l JOIN leave_profiles p ON p.id = l.user_id WHERE l.user_id = ?', [onlyUserId])
		: await pool.query('SELECT l.user_id, l.email, p.name, p.leave_entitlements FROM worksheet_links l JOIN leave_profiles p ON p.id = l.user_id');
	const results = [];
	for (const link of links) {
		const [pending] = await pool.query(
			"SELECT e.id, e.`date`, e.full_or_half, r.asked_on, r.reminded_on FROM leave_entries e " +
			"LEFT JOIN leave_type_requests r ON r.entry_id = e.id WHERE e.user_id = ? AND e.type = 'pending' ORDER BY e.`date`",
			[link.user_id]);
		const fresh = pending.filter(e => !e.asked_on);
		const due = pending.filter(e => e.asked_on && !e.reminded_on && String(e.asked_on).slice(0, 10) < today);
		for (const [list, reminder] of [[fresh, false], [due, true]]) {
			if (!list.length) continue;
			const mail = buildQuestionEmail(link.name, list, baseUrl, link.leave_entitlements, reminder);
			try {
				await getTransporter().sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to: link.email, ...mail });
				for (const e of list) {
					if (reminder) await pool.query('UPDATE leave_type_requests SET reminded_on = ? WHERE entry_id = ?', [today, e.id]);
					else await pool.query('INSERT INTO leave_type_requests (entry_id, user_id, asked_on) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE asked_on = VALUES(asked_on)', [e.id, link.user_id, today]);
				}
				results.push({ user_id: link.user_id, email: link.email, status: 'sent', days: list.length, reminder });
			} catch (err) {
				results.push({ user_id: link.user_id, email: link.email, status: 'failed', reason: err.message, reminder });
			}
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

module.exports = { ensureTables, syncOne, sendTypeQuestions, chooseType, readLeave, parseCsv, csvUrl };
