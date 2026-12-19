import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { setTotal } from '../common/paging.js';
import { ApiConflictResponse, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import { AdminPaymentDto, AdminPaymentQueryDto, PaymentDto, RecordPaymentDto, RejectPaymentDto, SubmitPaymentDto } from './dto/payment.dto.js';
import { PaymentsService } from './payments.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { branchScope } from '../rbac/access.js';

/** P5: the caller's own booking payments (CLIENT). */
@ApiTags('payments')
@Roles('CLIENT')
@ApiAuthErrors()
@Controller('me/bookings/:bookingId/payments')
export class MyPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post()
  @ApiCreatedResponse({ type: PaymentDto })
  @ApiValidationError()
  @ApiNotFoundError('BOOKING_NOT_FOUND (also for another customer\'s booking)')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'BOOKING_NOT_PAYABLE, PAYMENT_PENDING_EXISTS' })
  submit(@CurrentUser() user: AuthUser, @Param('bookingId') bookingId: string, @Body() dto: SubmitPaymentDto): Promise<PaymentDto> {
    return this.payments.submit(user, bookingId, dto);
  }

  @Get()
  @ApiOkResponse({ type: [PaymentDto] })
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  list(@CurrentUser() user: AuthUser, @Param('bookingId') bookingId: string): Promise<PaymentDto[]> {
    return this.payments.listForBooking(user, bookingId);
  }
}

/** P5: admin review of manual payments. */
@ApiTags('payments')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Permissions('payments:read')
  @Get()
  @ApiOkResponse({ type: [AdminPaymentDto] })
  async list(@Query() query: AdminPaymentQueryDto, @Res({ passthrough: true }) res: Response): Promise<AdminPaymentDto[]> {
    const [rows, total] = await Promise.all([this.payments.list(query), this.payments.count(query)]);
    setTotal(res, total);
    return rows;
  }

  @Permissions('payments:read')
  @Get(':id')
  @ApiOkResponse({ type: AdminPaymentDto })
  @ApiNotFoundError('PAYMENT_NOT_FOUND')
  get(@Param('id') id: string): Promise<AdminPaymentDto> {
    return this.payments.get(id);
  }

  @Permissions('payments:confirm')
  @Post()
  @ApiCreatedResponse({ type: AdminPaymentDto })
  @ApiValidationError()
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'BOOKING_NOT_PAYABLE, PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING' })
  record(@CurrentUser() user: AuthUser, @Body() dto: RecordPaymentDto): Promise<AdminPaymentDto> {
    return this.payments.record(user, dto, branchScope(user.access, 'payments:confirm'));
  }

  @Permissions('payments:confirm')
  @Post(':id/confirm')
  @HttpCode(200)
  @ApiOkResponse({ type: AdminPaymentDto })
  @ApiNotFoundError('PAYMENT_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'PAYMENT_INVALID_TRANSITION (not PENDING, e.g. already confirmed)' })
  confirm(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<AdminPaymentDto> {
    return this.payments.confirm(user, id);
  }

  @Permissions('payments:reject')
  @Post(':id/reject')
  @HttpCode(200)
  @ApiOkResponse({ type: AdminPaymentDto })
  @ApiValidationError()
  @ApiNotFoundError('PAYMENT_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'PAYMENT_INVALID_TRANSITION' })
  reject(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: RejectPaymentDto): Promise<AdminPaymentDto> {
    return this.payments.reject(user, id, dto.reason);
  }
}
