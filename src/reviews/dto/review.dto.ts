import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Trim } from '../../common/validation.js';
import { ReviewStatus } from '../../generated/prisma/enums.js';
import { REVIEW_COMMENT_MAX, REVIEW_MODERATION_TARGETS, type ReviewModerationTarget } from '../review-rules.js';

export class CreateReviewDto {
  @ApiProperty({ minimum: 1, maximum: 5, example: 5 }) @IsInt() @Min(1) @Max(5) rating!: number;
  @ApiPropertyOptional({ maxLength: REVIEW_COMMENT_MAX, description: 'Optional; an empty comment is stored as null' })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(REVIEW_COMMENT_MAX)
  comment?: string;
}

/** At least one field; `comment: ""` clears the comment. */
export class UpdateReviewDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 5 }) @IsOptional() @IsInt() @Min(1) @Max(5) rating?: number;
  @ApiPropertyOptional({ maxLength: REVIEW_COMMENT_MAX })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(REVIEW_COMMENT_MAX)
  comment?: string;
}

export class ModerateReviewDto {
  @ApiProperty({ enum: REVIEW_MODERATION_TARGETS }) @IsIn(REVIEW_MODERATION_TARGETS) status!: ReviewModerationTarget;
}

export class AdminReviewQueryDto {
  @ApiPropertyOptional({ enum: ReviewStatus }) @IsOptional() @IsIn(Object.values(ReviewStatus)) status?: ReviewStatus;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) serviceId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) staffId?: string;
}

export class PublicReviewQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) serviceId?: string;
}

/** The customer's own review. */
export class ReviewDto {
  @ApiProperty() id!: string;
  @ApiProperty() bookingId!: string;
  @ApiProperty() serviceId!: string;
  @ApiProperty() rating!: number;
  @ApiProperty({ type: String, nullable: true }) comment!: string | null;
  @ApiProperty({ enum: ReviewStatus }) status!: ReviewStatus;
  @ApiProperty() createdAt!: string;
  @ApiProperty() updatedAt!: string;
  @ApiProperty({ description: 'True while the customer may still edit it (7 days, not published)' }) editable!: boolean;
}

export class AdminReviewDto extends ReviewDto {
  @ApiProperty({ type: Number, nullable: true, description: 'Booking number' }) orderNumber!: number | null;
  @ApiProperty() customerId!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Full account name (admin only)' }) customerName!: string | null;
  @ApiProperty({ type: String, nullable: true }) serviceNameAr!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Specialist of the booking' }) staffId!: string | null;
  @ApiProperty({ type: String, nullable: true }) moderatedAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) moderatedByUserId!: string | null;
}

/** Public: PUBLISHED only, first name only; no ids of customers or bookings. */
export class PublicReviewDto {
  @ApiProperty() id!: string;
  @ApiProperty() serviceId!: string;
  @ApiProperty({ type: String, nullable: true }) serviceNameAr!: string | null;
  @ApiProperty({ description: 'First word of the customer name only' }) customerFirstName!: string;
  @ApiProperty() rating!: number;
  @ApiProperty({ type: String, nullable: true }) comment!: string | null;
  @ApiProperty() createdAt!: string;
}

/** Dashboard: GET /reviews/staff-summary. */
export class StaffRatingDto {
  @ApiProperty() staffId!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ type: Number, nullable: true }) average!: number | null;
  @ApiProperty() count!: number;
  @ApiProperty({ type: Number, nullable: true }) publishedAverage!: number | null;
  @ApiProperty() publishedCount!: number;
}
