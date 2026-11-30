/** Create a lock and exit without releasing it to model a crashed holder. */
const { mkdirSync, utimesSync } = require('node:fs');
mkdirSync(process.argv[2], { recursive: true });
const old = new Date(Date.now() - 60_000);
utimesSync(process.argv[2], old, old);
