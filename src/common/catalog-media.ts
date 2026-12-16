import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsOptional, Matches, MaxLength, ValidateIf } from 'class-validator';
import { AppException } from './app.exception.js';
import { ErrorCode } from './error-codes.js';
import { HttpStatus } from '@nestjs/common';

/** An https URL or a path served by this API's uploads route (/api/v1/uploads/..., see POST /uploads/images). */
export const IMAGE_URL = /^(https:\/\/[^\s]+|\/api\/v1\/uploads\/(?!.*\.\.)[A-Za-z0-9._\-/]+)$/;

/** Optional, nullable storefront image (null removes it). */
export const ImageUrlField = () =>
  applyDecorators(
    ApiPropertyOptional({ type: String, nullable: true, example: '/api/v1/uploads/images/abc.jpg', description: 'https URL or /api/v1/uploads/... path; null = default image' }),
    IsOptional(),
    ValidateIf((_o, v) => v !== null),
    Matches(IMAGE_URL),
    MaxLength(500),
  );

/** Optional, nullable ISO date-time (null = open-ended). */
export const OfferDateField = (description: string) =>
  applyDecorators(
    ApiPropertyOptional({ type: String, nullable: true, format: 'date-time', description }),
    IsOptional(),
    ValidateIf((_o, v) => v !== null),
    IsDateString({ strict: true }),
  );

/** undefined = keep, null = clear, string = set. */
export const dateFromApi = (v: string | null | undefined): Date | null | undefined =>
  v === undefined ? undefined : v === null ? null : new Date(v);

export const dateToApi = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** The strike-through price is only advertised inside its offer window (open bounds always match). */
export function isOfferActive(startsAt: Date | null, endsAt: Date | null, now = new Date()): boolean {
  return (!startsAt || startsAt <= now) && (!endsAt || endsAt > now);
}

/** Resulting window must not end before it starts. */
export function assertOfferWindow(startsAt: Date | null, endsAt: Date | null): void {
  if (startsAt && endsAt && endsAt <= startsAt) {
    throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'offerEndsAt', errors: ['afterOfferStartsAt'] }] });
  }
}

/** Storefront group keys: lowercase-kebab, e.g. "massage", "moroccan-bath". */
export const GROUP_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
