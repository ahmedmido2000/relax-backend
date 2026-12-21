import { Body, Controller, Get, Put, Query } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsOptional, Matches } from 'class-validator';
import { CurrentUser, Public, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { AvailabilityQueryDto } from '../availability/dto/availability.dto.js';
import { ApiAuthErrors, ApiValidationError } from '../common/swagger.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { BookingSettingsService, type BookingSettingsDto, type StaffOptionDto } from './booking-settings.service.js';

export class UpdateBookingSettingsDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() allowStaffChoice?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() requireCompletionCode?: boolean;
}

export class StaffOptionsQueryDto extends AvailabilityQueryDto {
  @ApiProperty({ example: '10:00' }) @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) startTime!: string;
}

@ApiTags('booking-settings')
@Controller('booking-settings')
export class BookingSettingsController {
  constructor(private readonly settings: BookingSettingsService) {}

  /** Public: what the booking page may offer (e.g. choosing the specialist). */
  @Public()
  @Get()
  @ApiOkResponse({ description: '{ allowStaffChoice, requireCompletionCode }' })
  get(): Promise<BookingSettingsDto> {
    return this.settings.get();
  }

  @Roles('ADMIN')
  @Permissions('settings:update')
  @Put()
  @ApiOkResponse({ description: 'Updated settings' })
  @ApiValidationError()
  @ApiAuthErrors()
  set(@CurrentUser() actor: AuthUser, @Body() dto: UpdateBookingSettingsDto): Promise<BookingSettingsDto> {
    return this.settings.set(actor, dto);
  }

  /** Public: specialists free at that time, with name and rating (no photo). STAFF_CHOICE_DISABLED (403) when off. */
  @Public()
  @Get('staff-options')
  @ApiOkResponse({ description: '[{ id, nameAr, nameEn, rating, reviewsCount }]' })
  @ApiValidationError()
  staffOptions(@Query() q: StaffOptionsQueryDto): Promise<StaffOptionDto[]> {
    return this.settings.staffOptions(q);
  }
}
