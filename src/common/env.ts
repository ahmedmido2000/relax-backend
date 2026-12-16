/** Fails fast at boot if required environment variables are missing. */
export function validateEnv(config: Record<string, unknown>): Record<string, unknown> {
  const required = ['DATABASE_URL', 'JWT_SECRET'];
  const missing = required.filter((key) => !config[key]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
  if (String(config.JWT_SECRET).length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters');
  }
  if (config.NODE_ENV === 'production') {
    if (!config.CORS_ORIGINS) throw new Error('CORS_ORIGINS is required in production (the site origin, e.g. https://example.com)');
    // Not fatal (the site still works), but worth seeing in the deploy logs.
    for (const w of productionWarnings(config)) console.warn(`[env] ${w}`);
  }
  return config;
}

/** Production settings that are missing but not required to boot. */
export function productionWarnings(config: Record<string, unknown>): string[] {
  const w: string[] = [];
  if (!config.CRON_SECRET) w.push('CRON_SECRET is not set: booking expiry and reminders will not run.');
  if (!config.MAIL_PROVIDER || config.MAIL_PROVIDER === 'dev-outbox') w.push('MAIL_PROVIDER is not a real provider: emails are not delivered.');
  if (config.SEED_ADMIN_PASSWORD) w.push('SEED_ADMIN_PASSWORD is set on the server: remove it after the first seed.');
  return w;
}
