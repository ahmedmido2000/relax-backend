import 'reflect-metadata';
// Must run before app.module (which loads the CommonJS @nestjs/throttler); see common/esm-require-bridge.ts.
import './common/esm-require-bridge.js';
import { Logger } from '@nestjs/common';
import { JobsService } from './jobs/jobs.service.js';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module.js';
import { applyTrustProxy } from './common/trust-proxy.js';
import { appValidationPipe } from './common/validation.js';
import { UPLOADS_URL_PREFIX, uploadsDir } from './site/uploads.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Real client IP for rate limiting behind a fixed number of reverse proxies (see common/trust-proxy.ts).
  const hops = applyTrustProxy(app, process.env);
  if (hops > 0) Logger.log(`Trusting ${hops} reverse proxy hop(s) for client IPs`, 'Bootstrap');

  app.setGlobalPrefix('api/v1');
  app.enableCors({
    origin: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((o) => o.trim()),
    // Local development calls the API cross-origin with the session cookie; production goes through the
    // frontend's same-origin /api/v1 proxy.
    credentials: true,
    allowedHeaders: ['Content-Type', 'Accept', 'Authorization', 'X-Relax-CSRF', 'X-Relax-Lang'],
    exposedHeaders: ['X-Total-Count'],
  });
  // Security headers on every response (the API serves JSON and uploaded images only, never HTML pages).
  app.use((_req: unknown, res: { setHeader(name: string, value: string): void }, next: () => void) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    if (process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });
  app.disable('x-powered-by');
  app.useGlobalPipes(appValidationPipe);
  // Site: uploaded storefront images (random names, never overwritten), served read-only with long caching.
  app.useStaticAssets(uploadsDir(), {
    prefix: UPLOADS_URL_PREFIX,
    index: false,
    dotfiles: 'deny',
    immutable: true,
    maxAge: '365d',
    setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
  });
  app.enableShutdownHooks();

  if (process.env.NODE_ENV !== 'production') {
    const doc = new DocumentBuilder()
      .setTitle("Let's Relax API")
      .setDescription('Errors are always `{ error: { code, details? } }`. Money is a JSON number in SAR (2 decimals).')
      .setVersion('0.1.0')
      .addBearerAuth()
      .build();
    SwaggerModule.setup('api/docs', app, () => SwaggerModule.createDocument(app, doc));
  }

  const port = Number(process.env.PORT ?? 4000);
  await app.listen(port);
  Logger.log(`API on http://localhost:${port}/api/v1 (docs: /api/docs)`, 'Bootstrap');
  startJobsTimer(app.get(JobsService));
}

/**
 * On a long-running server (any VPS or container host) the scheduled jobs run in-process every JOBS_INTERVAL_MINUTES
 * (default 10; 0 turns it off), so reminders and alerts go out on time without an external cron. Serverless hosts
 * (Vercel) never get here: they call the cron route instead.
 */
function startJobsTimer(jobs: JobsService): void {
  const minutes = Number(process.env.JOBS_INTERVAL_MINUTES ?? 10);
  if (process.env.VERCEL || !Number.isFinite(minutes) || minutes <= 0) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await jobs.runAll();
    } catch (err) {
      Logger.error(`scheduled jobs failed: ${(err as Error).message}`, 'Jobs');
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), minutes * 60_000).unref();
  Logger.log(`Scheduled jobs every ${minutes} min`, 'Jobs');
}

void bootstrap();
