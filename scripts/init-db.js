import { loadConfig } from '../lib/config.js';
import { AnalyticsStore } from '../lib/store.js';

const config = loadConfig();
const store = new AnalyticsStore(config.dbPath, { timezone: config.timezone });
store.close();
console.log(`Database SQLite siap digunakan: ${config.dbPath}`);
