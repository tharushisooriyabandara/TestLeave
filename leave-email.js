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
	if (entry.full_or_half === 'half') return 'Half Day';
	if (entry.full_or_half !== 'covered') return 'Full Day';
	const list = covers(entry);
	if (!list.length) return 'Full Day';
	const days = list.reduce((s, c) => s + (c.kind === 'half' ? 0.5 : c.kind === 'time' ? (hours(c.to) - hours(c.from) >= 8 ? 1 : 0.5) : 1), 0);
	return days < 1 ? 'Half Day' : 'Full Day';
}

/** "13:00" → "01:00 PM" */
function fmtTime(t) {
	const p = String(t || '').split(':');
	const hh = Number(p[0]);
	if (Number.isNaN(hh)) return '?';
	const h12 = hh % 12 || 12;
	return String(h12).padStart(2, '0') + ':' + String(Number(p[1]) || 0).padStart(2, '0') + ' ' + (hh < 12 ? 'AM' : 'PM');
}

function coverLength(c) {
	return c.kind === 'time' ? fmtTime(c.from) + ' – ' + fmtTime(c.to) : c.kind === 'half' ? 'Half Day' : 'Full Day';
}

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Who is on leave and who is covering on `day`, for every employee (keyed by user id). */
async function loadDay(pool, day) {
	const [profiles] = await pool.query('SELECT id, name, email FROM leave_profiles');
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
	return { leave: leave.sort(byName), covering: covering.sort(byName), profiles };
}

const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const LONG_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** e.g. "Friday, 04 December 2026" */
function fmtLongDate(iso) {
	const d = new Date(iso + 'T00:00:00Z');
	return LONG_DAYS[d.getUTCDay()] + ', ' + String(d.getUTCDate()).padStart(2, '0') + ' ' + LONG_MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}

function buildEmail(recipient, day, leave, covering) {
	const subject = 'Leave and Covering Details – ' + fmtLongDate(day);
	const firstName = String(recipient.name || '').trim().split(/\s+/)[0]; // "Tharushi Sooriyabandara" → "Tharushi"
	const greet = firstName ? 'Hi ' + firstName + ',' : 'Hi,';
	const intro = 'Please find below the leave and covering details for today, ' + fmtLongDate(day) + '.';
	const leaveLines = leave.map(x => x.name + ' – ' + x.length);
	const coverLines = covering.map(x => x.name + ' – ' + x.length + ' (Covering leave for ' + fmtLongDate(x.leaveDate) + ')');
	const textList = lines => lines.length ? lines.flatMap((l, i) => i ? ['', l] : [l]) : ['No one'];
	const text = [greet, '', intro, '',
		'On Leave Today', '', ...textList(leaveLines), '',
		'Covering Today', '', ...textList(coverLines)].join('\n');
	// Colours are set on every line, on a white table: some email apps (dark mode, Outlook)
	// drop or invert colours inherited from an outer box, which turned text white.
	const TEXT = 'color:#1f2937;font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;';
	const p = (s, extra) => '<p style="margin:0 0 0.75rem;' + TEXT + (extra || '') + '">' + esc(s) + '</p>';
	// Each section is a small table; every cell sets its own colours for the same reason.
	const cell = 'padding:8px 12px;border:1px solid #e5e7eb;font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1f2937;background:#ffffff;text-align:left;vertical-align:top;';
	const table = (headBg, headColor, heads, rows) => rows.length
		? '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;margin:0 0 0.5rem;">' +
			'<tr>' + heads.map(t => '<th style="' + cell + 'background:' + headBg + ';color:' + headColor + ';font-weight:600;">' + esc(t) + '</th>').join('') + '</tr>' +
			rows.map(r => '<tr>' + r.map(v => '<td style="' + cell + '">' + esc(v) + '</td>').join('') + '</tr>').join('') +
			'</table>'
		: p('No one', 'margin:0 0 0.35rem;color:#6b7280;');
	const h3 = (s, color) => '<h3 style="margin:1.25rem 0 0.5rem;font-family:Segoe UI,Arial,sans-serif;font-size:15px;color:' + color + ';">' + esc(s) + '</h3>';
	const html = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;">' +
		'<tr><td style="padding:16px;background:#ffffff;' + TEXT + '"><div style="max-width:600px;">' +
		p(greet) + p(intro) +
		h3('On Leave Today', '#b4235a') +
		table('#fde4e8', '#9f1239', ['Name', 'Leave'], leave.map(x => [x.name, x.length])) +
		h3('Covering Today', '#15803d') +
		table('#dcf5e3', '#166534', ['Name', 'Cover time', 'Covering leave for'], covering.map(x => [x.name, x.length, fmtLongDate(x.leaveDate)])) +
		'</div></td></tr></table>';
	return { subject, text, html };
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
		? await pool.query('SELECT id, recipient_user_id, name, email, user_ids FROM leave_email_recipients WHERE id = ?', [onlyId])
		: await pool.query('SELECT id, recipient_user_id, name, email, user_ids FROM leave_email_recipients');
	const { leave, covering, profiles } = await loadDay(pool, day);
	const results = [];
	const reached = new Set(), reachedEmails = new Set();
	for (const r of rows) {
		const ids = new Set(parseJson(r.user_ids));
		// The recipient's own leave and covering are always included, ticked or not.
		// Recipients saved before recipient_user_id existed are matched by name.
		const ownId = r.recipient_user_id || (profiles.find(p => p.name === r.name) || {}).id;
		if (ownId) { ids.add(ownId); reached.add(ownId); }
		reachedEmails.add(String(r.email).trim().toLowerCase());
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
	// Everyone else gets their own leave and covering, on days they have any: at the email typed in
	// Worksheet sync, else the email in their profile.
	if (!onlyId) {
		let wsLinks = [];
		try { [wsLinks] = await pool.query("SELECT user_id, email FROM worksheet_links WHERE email <> ''"); } catch { /* no worksheet links yet */ }
		const wsEmail = new Map(wsLinks.map(l => [l.user_id, l.email]));
		const links = profiles.map(p => ({ user_id: p.id, email: wsEmail.get(p.id) || p.email })).filter(l => l.email);
		for (const l of links) {
			const email = String(l.email).trim();
			if (reached.has(l.user_id) || reachedEmails.has(email.toLowerCase())) continue; // already gets the email above
			const myLeave = leave.filter(x => x.user_id === l.user_id);
			const myCovering = covering.filter(x => x.user_id === l.user_id);
			if (!myLeave.length && !myCovering.length) continue;
			const profile = profiles.find(p => p.id === l.user_id) || {};
			const mail = buildEmail({ name: profile.name, email }, day, myLeave, myCovering);
			try {
				await getTransporter().sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to: email, ...mail });
				results.push({ user_id: l.user_id, email, source: 'worksheet', status: 'sent' });
			} catch (err) {
				results.push({ user_id: l.user_id, email, source: 'worksheet', status: 'failed', reason: err.message });
			}
		}
	}
	return { date: day, results };
}

module.exports = { emailConfigured, missingEmailSettings, getTransporter, sendLeaveEmails, todayIso };
