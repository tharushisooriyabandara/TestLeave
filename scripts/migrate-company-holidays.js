// Adds the company_holidays table to an existing database.
// Admins add company holidays in the app; everyone's leave calendar shows them.
// Run:  npm run migrate-company-holidays    (safe to re-run)

const mysql = require('mysql2/promise');
const dbConfig = require('../db-config');

(async () => {
	const cfg = dbConfig();
	const db = await mysql.createConnection(cfg);
	try {
		await db.query(
			'CREATE TABLE IF NOT EXISTS company_holidays (' +
			'  id         VARCHAR(64)  NOT NULL,' +
			'  `date`     DATE         NOT NULL,' +
			'  name       VARCHAR(120) NOT NULL,' +
			'  created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
			'  PRIMARY KEY (id),' +
			'  KEY company_holidays_date_idx (`date`)' +
			') ENGINE=InnoDB');
		console.log('Company holidays migration done on ' + cfg.host);
	} finally {
		await db.end();
	}
})().catch(err => {
	console.error('Migration failed: ' + err.message);
	process.exit(1);
});
