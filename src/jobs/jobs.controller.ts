import { Controller, Get, Headers, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Public } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { JobsService, type JobsResult } from './jobs.service.js';

const digest = (v: string) => createHash('sha256').update(v).digest();

/**
 * Cron entry point. Vercel Cron calls GET with `Authorization: Bearer <CRON_SECRET>`. Without CRON_SECRET configured
 * the route answers 404, so it is never open by mistake.
 */
@ApiExcludeController()
@Controller('internal/jobs')
export class JobsController {
  constructor(
    private readonly jobs: JobsService,
    private readonly config: ConfigService,
  ) {}

  @Public()
  @Get('run')
  run(@Headers('authorization') authorization?: string): Promise<JobsResult> {
    const secret = this.config.get<string>('CRON_SECRET');
    if (!secret || secret.length < 16) throw new AppException(ErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND);
    const given = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!timingSafeEqual(digest(given), digest(secret))) throw new AppException(ErrorCode.UNAUTHENTICATED, HttpStatus.UNAUTHORIZED);
    return this.jobs.runAll();
  }
}
