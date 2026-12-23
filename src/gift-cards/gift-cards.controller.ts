import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiConflictResponse, ApiCreatedResponse, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { GiftCardRedeemRateLimit } from '../common/rate-limit.js';
import { ApiAuthErrors, ApiNotFoundError, ApiRateLimitError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import { PageQueryDto, setTotal } from '../common/paging.js';
import { Trim } from '../common/validation.js';
import type { Response } from 'express';
import type { WalletSummaryDto } from '../wallet/wallet.service.js';
import { GiftCardsService, type CreatedGiftCardDto, type GiftCardDto, type GiftCardListDto, type GiftCardStatus, type GiftCardSummaryDto } from './gift-cards.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = ['ACTIVE', 'REDEEMED', 'EXPIRED', 'CANCELLED'] as const;

export class CreateGiftCardDto {
  @ApiProperty({ example: 200, description: 'Whole SAR, 50-5000' }) @IsInt() @Min(50) @Max(5000) amount!: number;
  @ApiPropertyOptional({ example: '2027-11-25', description: 'Last valid day (inclusive, Riyadh); default: 12 months from today' })
  @IsOptional() @Matches(DATE) expiresOn?: string;
  @ApiPropertyOptional({ maxLength: 200 }) @IsOptional() @Trim() @IsString() @MaxLength(200) note?: string;
}

export class UpdateGiftCardDto {
  @ApiPropertyOptional({ example: '2027-12-31' }) @IsOptional() @Matches(DATE) expiresOn?: string;
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 200 }) @IsOptional() @Trim() @IsString() @MaxLength(200) note?: string | null;
}

export class GiftCardListQueryDto extends PageQueryDto {
  @IsOptional() @IsIn(STATUSES) status?: GiftCardStatus;
  @ApiPropertyOptional({ description: 'Last 4 of the code, or the sender / recipient name or mobile' }) @IsOptional() @Trim() @IsString() @MaxLength(100) q?: string;
}

export class RedeemGiftCardDto {
  @ApiProperty({ example: 'K7Q2-M9XA-P4TB-H8RD' }) @IsString() @MinLength(1) @MaxLength(40) code!: string;
}

/** F7: gift cards, ADMIN only. Admin-issued (no online sale). No DELETE: unredeemed cards can be cancelled. */
@ApiTags('gift-cards')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('gift-cards')
export class GiftCardsController {
  constructor(private readonly cards: GiftCardsService) {}

  @Permissions('gift-cards:read')
  @Get()
  @ApiOkResponse({ description: 'Newest first, paged (X-Total-Count); optional status filter and search. Codes are never listed (last 4 only).' })
  @ApiValidationError()
  async list(@Query() q: GiftCardListQueryDto, @Res({ passthrough: true }) res: Response): Promise<GiftCardListDto[]> {
    const { rows, total } = await this.cards.list(q);
    setTotal(res, total);
    return rows;
  }

  @Permissions('gift-cards:read')
  @Get('summary')
  @ApiOkResponse({ description: '{ ACTIVE, REDEEMED, EXPIRED, CANCELLED }: { count, amount } each' })
  summary(): Promise<GiftCardSummaryDto> {
    return this.cards.summary();
  }

  /** Returns the full code ONCE; only its hash is stored. Errors: VALIDATION_FAILED, INVALID_DATE_RANGE (400). */
  @Permissions('gift-cards:create')
  @Post()
  @ApiCreatedResponse({ description: 'The card and its full code (shown this one time only)' })
  @ApiValidationError()
  create(@CurrentUser() actor: AuthUser, @Body() dto: CreateGiftCardDto): Promise<CreatedGiftCardDto> {
    return this.cards.create(actor, dto);
  }

  @Permissions('gift-cards:update')
  @Patch(':id')
  @ApiOkResponse({ description: 'The updated card' })
  @ApiValidationError()
  @ApiNotFoundError('GIFT_CARD_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'GIFT_CARD_NOT_EDITABLE (redeemed or cancelled)' })
  update(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: UpdateGiftCardDto): Promise<GiftCardDto> {
    return this.cards.update(actor, id, dto);
  }

  @Permissions('gift-cards:cancel')
  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOkResponse({ description: 'The cancelled card' })
  @ApiNotFoundError('GIFT_CARD_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'GIFT_CARD_NOT_EDITABLE (redeemed or cancelled)' })
  cancel(@CurrentUser() actor: AuthUser, @Param('id') id: string): Promise<GiftCardDto> {
    return this.cards.cancel(actor, id);
  }
}

/** F7: customer redemption into the own wallet. Rate-limited (5 attempts / minute per IP). */
@ApiTags('gift-cards')
@Roles('CLIENT')
@ApiAuthErrors()
@Controller('me/gift-cards')
export class MyGiftCardsController {
  constructor(private readonly cards: GiftCardsService) {}

  /** The whole amount is credited to the wallet. Any unusable code: 400 GIFT_CARD_INVALID (same answer for all). */
  @GiftCardRedeemRateLimit()
  @Post('redeem')
  @HttpCode(200)
  @ApiOkResponse({ description: 'The wallet after the credit: { balance, entries, creditedAmount }' })
  @ApiValidationError()
  @ApiRateLimitError()
  redeem(@CurrentUser() user: AuthUser, @Body() dto: RedeemGiftCardDto): Promise<WalletSummaryDto & { creditedAmount: number }> {
    return this.cards.redeem(user, dto.code);
  }
}
