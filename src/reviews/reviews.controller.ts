import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiConflictResponse, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import {
  AdminReviewDto,
  StaffRatingDto,
  AdminReviewQueryDto,
  CreateReviewDto,
  ModerateReviewDto,
  PublicReviewDto,
  PublicReviewQueryDto,
  ReviewDto,
  UpdateReviewDto,
} from './dto/review.dto.js';
import { ReviewsService } from './reviews.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';

/** W2-F2: the caller's own reviews (CLIENT). */
@ApiTags('reviews')
@Roles('CLIENT')
@ApiAuthErrors()
@Controller('me')
export class MyReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Post('bookings/:bookingId/review')
  @ApiCreatedResponse({ type: ReviewDto })
  @ApiValidationError()
  @ApiNotFoundError('BOOKING_NOT_FOUND (also for another customer\'s booking)')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'REVIEW_BOOKING_NOT_COMPLETED, REVIEW_BOOKING_NOT_PAID, REVIEW_ALREADY_EXISTS' })
  create(@CurrentUser() user: AuthUser, @Param('bookingId') bookingId: string, @Body() dto: CreateReviewDto): Promise<ReviewDto> {
    return this.reviews.create(user, bookingId, dto);
  }

  @Patch('reviews/:id')
  @ApiOkResponse({ type: ReviewDto })
  @ApiValidationError()
  @ApiNotFoundError('REVIEW_NOT_FOUND (also for another customer\'s review)')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'REVIEW_NOT_EDITABLE (published), REVIEW_EDIT_WINDOW_CLOSED (after 7 days)' })
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateReviewDto): Promise<ReviewDto> {
    return this.reviews.update(user, id, dto);
  }

  @Get('reviews')
  @ApiOkResponse({ type: [ReviewDto] })
  listMine(@CurrentUser() user: AuthUser): Promise<ReviewDto[]> {
    return this.reviews.listMine(user);
  }
}

/** W2-F2: admin moderation. */
@ApiTags('reviews')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('reviews')
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Permissions('reviews:read')
  @Get('staff-summary')
  @ApiOkResponse({ type: [StaffRatingDto] })
  staffSummary(): Promise<StaffRatingDto[]> {
    return this.reviews.staffSummary();
  }

  @Permissions('reviews:read')
  @Get()
  @ApiOkResponse({ type: [AdminReviewDto] })
  @ApiValidationError()
  list(@Query() query: AdminReviewQueryDto): Promise<AdminReviewDto[]> {
    return this.reviews.list(query);
  }

  @Permissions('reviews:moderate')
  @Patch(':id/status')
  @ApiOkResponse({ type: AdminReviewDto })
  @ApiValidationError()
  @ApiNotFoundError('REVIEW_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'REVIEW_INVALID_TRANSITION (already in that status)' })
  moderate(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: ModerateReviewDto): Promise<AdminReviewDto> {
    return this.reviews.moderate(user, id, dto.status);
  }
}

/** W2-F2: published reviews for the public site (first name only). Rate-limited by the global throttler. */
@ApiTags('reviews')
@Controller('public/reviews')
export class PublicReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Public()
  @Get()
  @ApiOkResponse({ type: [PublicReviewDto] })
  @ApiValidationError()
  list(@Query() query: PublicReviewQueryDto): Promise<PublicReviewDto[]> {
    return this.reviews.listPublic(query);
  }
}

/** Staff portal: the specialist's own published reviews (read-only). */
@ApiTags('me')
@Roles('STAFF')
@ApiAuthErrors()
@Controller('me/staff')
export class StaffReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Get('reviews')
  @ApiOkResponse({ description: 'average, count and the published reviews of the caller' })
  listOwn(@CurrentUser() user: AuthUser) {
    return this.reviews.listOwnAsStaff(user.id);
  }
}
