import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CONFIG_PATH = path.join(ROOT_DIR, 'config', 'app.config.json');

export function loadConfig(configPath = DEFAULT_CONFIG_PATH, env = process.env) {
  const raw = fs.readFileSync(configPath, 'utf8');
  const fileConfig = JSON.parse(raw);

  const portEnv = env.PORT ? Number.parseInt(env.PORT, 10) : NaN;
  const timeoutEnv = env.AI_TIMEOUT_MS ? Number.parseInt(env.AI_TIMEOUT_MS, 10) : NaN;

  const dbPathRaw = env.DB_PATH || fileConfig.dbPath || 'LocalData/analytics.db';
  const dbPath = dbPathRaw === ':memory:' || path.isAbsolute(dbPathRaw)
    ? dbPathRaw
    : path.resolve(ROOT_DIR, dbPathRaw);

  const backupDirRaw = env.BACKUP_DIR || fileConfig.backupDir || 'backups';
  const backupDir = path.isAbsolute(backupDirRaw)
    ? backupDirRaw
    : path.resolve(ROOT_DIR, backupDirRaw);

  return {
    ...fileConfig,
    rootDir: ROOT_DIR,
    host: env.HOST || fileConfig.host || '127.0.0.1',
    port: Number.isInteger(portEnv) && portEnv >= 0 && portEnv <= 65535 ? portEnv : (fileConfig.port ?? 3000),
    timezone: env.TIMEZONE || fileConfig.timezone || 'Asia/Jakarta',
    dbPath,
    backupDir,
    tiktok: {
      username: (env.TIKTOK_USERNAME || '').trim().replace(/^@+/, ''),
      eulerApiKey: (env.EULER_API_KEY || '').trim(),
    },
    ai: {
      ...fileConfig.ai,
      provider: (env.AI_PROVIDER || fileConfig.ai?.provider || 'local').trim().toLowerCase(),
      baseUrl: (env.AI_BASE_URL || fileConfig.ai?.baseUrl || '').trim(),
      apiKey: (env.AI_API_KEY || '').trim(),
      model: (env.AI_MODEL || fileConfig.ai?.model || '').trim(),
      timeoutMs: Number.isInteger(timeoutEnv) && timeoutEnv >= 1000 ? timeoutEnv : (fileConfig.ai?.timeoutMs ?? 20000),
    },
  };
}

export function formatDayInTimezone(timestampMs = Date.now(), timezone = 'Asia/Jakarta') {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return formatter.format(new Date(timestampMs));
  } catch {
    return new Date(timestampMs).toISOString().slice(0, 10);
  }
}


export function formatSessionLabel(username, timestamp = Date.now(), timezone = 'Asia/Jakarta') {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, day: '2-digit', month: '2-digit', year: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(timestamp)).map(p => [p.type, p.value]));
  return `[LIVE] @${String(username).replace(/^@+/, '')} (${parts.day}-${parts.month}-${parts.year}:${parts.hour}-${parts.minute}-${parts.second})`;
}
