import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, HttpStatus, Res } from '@nestjs/common';
import type { Response } from 'express';
import { setTotal } from '../common/paging.js';
import { ApiConflictResponse, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import { assertVisitAddress, BookingsService } from './bookings.service.js';
import {
  AdminBookingDto,
  AdminBookingQueryDto,
  AdminCreateBookingDto,
  AdminMoveBookingDto,
  BookingQuoteDto,
  CancelBookingDto, RescheduleBookingDto,
  CreateBookingDto,
  CustomerBookingDto,
  StaffBookingDto,
  UpdateBookingStatusDto,
  UpdateStaffBookingStatusDto,
  DeclineStaffBookingDto,
} from './dto/booking.dto.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { branchScope, hasPermission } from '../rbac/access.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';

/** P4: create (verified customers) and admin management. */
@ApiTags('bookings')
@ApiAuthErrors()
@Controller('bookings')
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Roles('CLIENT')
  @Post()
  @ApiCreatedResponse({ type: CustomerBookingDto })
  @ApiValidationError()
  @ApiNotFoundError('SERVICE_NOT_FOUND or BRANCH_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'BOOKING_SLOT_UNAVAILABLE' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateBookingDto): Promise<CustomerBookingDto> {
    assertVisitAddress(dto);
    return this.bookings.create(user, dto);
  }

  /** F2: price preview (optional couponCode). Writes nothing and reserves no coupon use; POST /bookings re-checks. */
  @Roles('CLIENT')
  @Post('quote')
  @HttpCode(200)
  @ApiOkResponse({ type: BookingQuoteDto })
  @ApiValidationError()
  @ApiNotFoundError('SERVICE_NOT_FOUND or BRANCH_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'BOOKING_SLOT_UNAVAILABLE' })
  quote(@CurrentUser() user: AuthUser, @Body() dto: CreateBookingDto): Promise<BookingQuoteDto> {
    return this.bookings.quote(user, dto);
  }

  /** Dashboard: booking entered by an admin (phone, WhatsApp, Instagram…) for an existing or new customer. */
  @Permissions('bookings:create')
  @Roles('ADMIN')
  @Post('admin')
  @ApiCreatedResponse({ type: AdminBookingDto })
  @ApiValidationError()
  @ApiNotFoundError('CUSTOMER_NOT_FOUND, SERVICE_NOT_FOUND or BRANCH_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'BOOKING_SLOT_UNAVAILABLE, BOOKING_CUSTOMER_OVERLAP, PHONE_TAKEN' })
  adminCreate(@CurrentUser() user: AuthUser, @Body() dto: AdminCreateBookingDto): Promise<AdminBookingDto> {
    return this.bookings.adminCreate(user, dto, undefined, branchScope(user.access, 'bookings:create'));
  }

  @Permissions('bookings:read')
  @Roles('ADMIN')
  @Get()
  @ApiOkResponse({ type: [AdminBookingDto] })
  async list(@CurrentUser() user: AuthUser, @Query() query: AdminBookingQueryDto, @Res({ passthrough: true }) res: Response): Promise<AdminBookingDto[]> {
    const scope = branchScope(user.access, 'bookings:read');
    const [rows, total] = await Promise.all([this.bookings.list(query, scope), this.bookings.count(query, scope)]);
    setTotal(res, total);
    return rows;
  }

  @Permissions('bookings:read')
  @Roles('ADMIN')
  @Get(':id')
  @ApiOkResponse({ type: AdminBookingDto })
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<AdminBookingDto> {
    return this.bookings.get(id, branchScope(user.access, 'bookings:read'));
  }

  /** Dashboard: new date / time and/or another specialist for a PENDING or CONFIRMED booking. */
  @Permissions('bookings:update')
  @Roles('ADMIN')
  @Patch(':id/assignment')
  @ApiOkResponse({ type: AdminBookingDto })
  @ApiValidationError()
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'STAFF_NOT_AVAILABLE, BOOKING_SLOT_UNAVAILABLE or BOOKING_INVALID_TRANSITION' })
  move(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: AdminMoveBookingDto): Promise<AdminBookingDto> {
    return this.bookings.adminMove(user, id, dto, undefined, branchScope(user.access, 'bookings:update'));
  }

  @Permissions('bookings:update')
  @Roles('ADMIN')
  @Patch(':id/status')
  @ApiOkResponse({ type: AdminBookingDto })
  @ApiValidationError()
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'BOOKING_INVALID_TRANSITION' })
  async updateStatus(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateBookingStatusDto): Promise<AdminBookingDto> {
    // W2-F4: cancelling also needs bookings:cancel; branch-scoped roles act on their branches only.
    if (dto.status === 'CANCELLED' && !hasPermission(user.access, 'bookings:cancel')) {
      throw new AppException(ErrorCode.FORBIDDEN, HttpStatus.FORBIDDEN, { required: ['bookings:cancel'] });
    }
    return this.bookings.updateStatus(user, id, dto.status, dto.reason, undefined, branchScope(user.access, 'bookings:update'));
  }
}

/** Staff: only bookings assigned to the caller's active staff profile; CONFIRMED -> COMPLETED | NO_SHOW after start. */
@ApiTags('bookings')
@Roles('STAFF')
@ApiAuthErrors()
@Controller('me/staff/bookings')
export class StaffBookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Get()
  @ApiOkResponse({ type: [StaffBookingDto] })
  list(@CurrentUser() user: AuthUser): Promise<StaffBookingDto[]> {
    return this.bookings.listForStaff(user.id);
  }

  @Get(':id')
  @ApiOkResponse({ type: StaffBookingDto })
  @ApiNotFoundError('BOOKING_NOT_FOUND (also for another staff member\'s booking)')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<StaffBookingDto> {
    return this.bookings.getForStaff(user.id, id);
  }

  @Patch(':id/status')
  @ApiOkResponse({ type: StaffBookingDto })
  @ApiValidationError()
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'BOOKING_INVALID_TRANSITION (not CONFIRMED, not started yet, or changed concurrently)' })
  updateStatus(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateStaffBookingStatusDto): Promise<StaffBookingDto> {
    return this.bookings.updateStatusAsStaff(user, id, dto.status, undefined, dto.completionCode);
  }

  /** Decline an assigned booking before it starts; it returns to PENDING for the admin to reassign. */
  @Post(':id/decline')
  @HttpCode(200)
  @ApiOkResponse({ type: StaffBookingDto })
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'BOOKING_INVALID_TRANSITION (already started or not PENDING/CONFIRMED)' })
  decline(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: DeclineStaffBookingDto): Promise<StaffBookingDto> {
    return this.bookings.declineAsStaff(user, id, dto.reason);
  }
}

/** P4: the caller's own bookings only (CLIENT). */
@ApiTags('bookings')
@Roles('CLIENT')
@ApiAuthErrors()
@Controller('me/bookings')
export class MyBookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Get()
  @ApiOkResponse({ type: [CustomerBookingDto] })
  list(@CurrentUser() user: AuthUser): Promise<CustomerBookingDto[]> {
    return this.bookings.listOwn(user.id);
  }

  @Get(':id')
  @ApiOkResponse({ type: CustomerBookingDto })
  @ApiNotFoundError('BOOKING_NOT_FOUND (also for another customer\'s booking)')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<CustomerBookingDto> {
    return this.bookings.getOwn(user.id, id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOkResponse({ type: CustomerBookingDto })
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'BOOKING_CANNOT_CANCEL' })
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: CancelBookingDto): Promise<CustomerBookingDto> {
    return this.bookings.cancelOwn(user, id, dto.reason);
  }

  /** Slice 3: move the booking to another free time (>= 12 h before the current start; same price). */
  @Post(':id/reschedule')
  @HttpCode(200)
  @ApiOkResponse({ type: CustomerBookingDto })
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'BOOKING_CANNOT_RESCHEDULE, BOOKING_SLOT_UNAVAILABLE, BOOKING_CUSTOMER_OVERLAP' })
  reschedule(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: RescheduleBookingDto): Promise<CustomerBookingDto> {
    return this.bookings.rescheduleOwn(user, id, dto);
  }
}
