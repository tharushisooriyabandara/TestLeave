// Daily leave email: each recipient the admin set up gets today's leave and covering
// details for the employees the admin picked for them. Sent by the Vercel cron
// (vercel.json → /api/cron/leave-email) or by an admin with "Send now".
//
// Needs SMTP settings in the environment (.env locally, Project Settings on Vercel):
//   SMTP_HOST, SMTP_PORT (587, or 465 with SMTP_SECURE=true), SMTP_USER, SMTP_PASS, MAIL_FROM

const nodemailer = require('nodemailer');

const TIME_ZONE = process.env.LEAVE_EMAIL_TZ || 'Asia/Colombo';

const REQUIRED_SETTINGS = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'];
/** Names of required settings the server can't see (empty when email is set up). */
function missingEmailSettings() {
	return REQUIRED_SETTINGS.filter(k => !String(process.env[k] || '').trim());
}
function emailConfigured() {
	return missingEmailSettings().length === 0;
}

let transporter = null;
function getTransporter() {
	if (!transporter) {
		const port = Number(process.env.SMTP_PORT) || 587;
		transporter = nodemailer.createTransport({
			host: process.env.SMTP_HOST,
			port,
			secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465,
			auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
		});
	}
	return transporter;
}

/** Today's date (YYYY-MM-DD) in the office time zone, not the server's (Vercel runs in UTC). */
function todayIso() {
	return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function addDays(iso, n) {
	const d = new Date(iso + 'T00:00:00Z');
	d.setUTCDate(d.getUTCDate() + n);
	return d.toISOString().slice(0, 10);
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(iso, withYear) {
	const d = new Date(iso + 'T00:00:00Z');
	return DAYS[d.getUTCDay()] + ', ' + String(d.getUTCDate()).padStart(2, '0') + ' ' + MONTHS[d.getUTCMonth()] +
		(withYear ? ' ' + d.getUTCFullYear() : '');
}

function parseJson(v) {
	if (v == null) return [];
	if (typeof v !== 'string') return v;
	try { return JSON.parse(v); } catch { return []; }
}

function covers(entry) {
	return (Array.isArray(entry.cover_details) ? entry.cover_details : parseJson(entry.cover_details))
		.filter(c => c && String(c.date || '').length >= 10);
}

const hours = t => { const p = String(t || '').split(':'); return Number(p[0]) + (Number(p[1]) || 0) / 60; };

/** Same rule as the calendar: covered leave's length comes from its cover rows. */
function leaveLength(entry) {
	if (entry.full_or_half === 'half') return 'Half day';
	if (entry.full_or_half !== 'covered') return 'Full day';
	const list = covers(entry);
	if (!list.length) return 'Full day';
	const days = list.reduce((s, c) => s + (c.kind === 'half' ? 0.5 : c.kind === 'time' ? (hours(c.to) - hours(c.from) >= 8 ? 1 : 0.5) : 1), 0);
	return days < 1 ? 'Half day' : 'Full day';
}

function coverLength(c) {
	return c.kind === 'time' ? (c.from || '?') + '–' + (c.to || '?') : c.kind === 'half' ? 'Half day' : 'Full day';
}

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Who is on leave and who is covering on `day`, for every employee (keyed by user id). */
async function loadDay(pool, day) {
	const [profiles] = await pool.query('SELECT id, name FROM leave_profiles');
	const names = Object.fromEntries(profiles.map(p => [p.id, p.name]));
	const [onDay] = await pool.query(
		'SELECT user_id, full_or_half, cover_details FROM leave_entries WHERE `date` = ?', [day]);
	// Cover days can be far from the leave day: look a year either side.
	const [covered] = await pool.query(
		"SELECT user_id, `date`, cover_details FROM leave_entries WHERE full_or_half = 'covered' AND `date` BETWEEN ? AND ?",
		[addDays(day, -366), addDays(day, 366)]);
	const leave = onDay.map(e => ({ user_id: e.user_id, name: names[e.user_id] || 'Unknown user', length: leaveLength(e) }));
	const covering = [];
	covered.forEach(e => covers(e).filter(c => c.date === day).forEach(c => covering.push({
		user_id: e.user_id, name: names[e.user_id] || 'Unknown user', length: coverLength(c), leaveDate: String(e.date).slice(0, 10)
	})));
	const byName = (a, b) => a.name.localeCompare(b.name);
	return { leave: leave.sort(byName), covering: covering.sort(byName) };
}

const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const LONG_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** e.g. "Monday, 28 December 2026" */
function fmtLongDate(iso) {
	const d = new Date(iso + 'T00:00:00Z');
	return LONG_DAYS[d.getUTCDay()] + ', ' + d.getUTCDate() + ' ' + LONG_MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}

function buildEmail(recipient, day, leave, covering) {
	const title = 'Leave and Covering Details – ' + fmtLongDate(day);
	const greet = recipient.name ? 'Hi ' + recipient.name + ',' : 'Hi,';
	const leaveLines = leave.map(x => x.name + ' — ' + x.length);
	const coverLines = covering.map(x => x.name + ' — ' + x.length + ' (covering leave on ' + fmtDate(x.leaveDate) + ')');
	const text = [greet, '', 'Today below are leave and covering details.', '',
		'On leave today', '', ...(leaveLines.length ? leaveLines : ['No one']), '',
		'Covering today', '', ...(coverLines.length ? coverLines : ['No one']), '',
		'Delivergate Leave Logs'].join('\n');
	const list = (lines, color) => lines.length
		? '<ul style="margin:0.25rem 0 1rem;padding-left:1.25rem;">' + lines.map(l => '<li style="margin:0.2rem 0;">' + esc(l) + '</li>').join('') + '</ul>'
		: '<p style="margin:0.25rem 0 1rem;color:#777;">No one</p>';
	const html = '<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1f2937;max-width:560px;">' +
		'<p style="margin-top:0;">' + esc(greet) + '</p><p>Today below are leave and covering details.</p>' +
		'<h3 style="color:#b4235a;font-size:15px;margin:1rem 0 0;">On leave today</h3>' + list(leaveLines) +
		'<h3 style="color:#15803d;font-size:15px;margin:1rem 0 0;">Covering today</h3>' + list(coverLines) +
		'<p style="color:#777;font-size:12px;margin-top:1.5rem;">Delivergate Leave Logs</p></div>';
	return { subject: title, text, html };
}

/**
 * Sends today's email to each recipient (or only `onlyId`). A recipient whose employees
 * have no leave and no covering today gets nothing, unless `sendEmpty` (used by "Send now").
 */
async function sendLeaveEmails(pool, { onlyId, sendEmpty } = {}) {
	if (!emailConfigured()) {
		throw Object.assign(new Error('Email is not set up on the server: add SMTP_HOST, SMTP_USER, SMTP_PASS and MAIL_FROM to its environment variables.'), { status: 400 });
	}
	const day = todayIso();
	const [rows] = onlyId
		? await pool.query('SELECT id, name, email, user_ids FROM leave_email_recipients WHERE id = ?', [onlyId])
		: await pool.query('SELECT id, name, email, user_ids FROM leave_email_recipients');
	const { leave, covering } = await loadDay(pool, day);
	const results = [];
	for (const r of rows) {
		const ids = new Set(parseJson(r.user_ids));
		const myLeave = leave.filter(x => ids.has(x.user_id));
		const myCovering = covering.filter(x => ids.has(x.user_id));
		if (!myLeave.length && !myCovering.length && !sendEmpty) {
			results.push({ id: r.id, email: r.email, status: 'skipped', reason: 'No leave or covering today' });
			continue;
		}
		const mail = buildEmail(r, day, myLeave, myCovering);
		try {
			await getTransporter().sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to: r.email, ...mail });
			results.push({ id: r.id, email: r.email, status: 'sent' });
		} catch (err) {
			results.push({ id: r.id, email: r.email, status: 'failed', reason: err.message });
		}
	}
	return { date: day, results };
}

module.exports = { emailConfigured, missingEmailSettings, sendLeaveEmails, todayIso };
