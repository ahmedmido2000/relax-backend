import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiNoContentResponse, ApiOkResponse, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { SAUDI_MOBILE } from '../account/dto/account.dto.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError } from '../common/swagger.js';
import { Trim } from '../common/validation.js';
import {
  CUSTOMERS_MAX_PAGE_SIZE,
  CustomersService,
  type CustomerDetailDto,
  type CustomerNoteDto,
  type CustomerPageDto,
  type CustomerStatusFilter,
} from './customers.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { SEGMENTS, type Segment } from './customer-segments.js';

export class CustomerListQueryDto {
  /** Searches name, email and phone (case-insensitive, partial match). */
  @IsOptional() @Trim() @IsString() @MaxLength(100) q?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(CUSTOMERS_MAX_PAGE_SIZE) pageSize?: number;
  @ApiPropertyOptional({ enum: ['active', 'inactive', 'deleted'] })
  @IsOptional() @IsIn(['active', 'inactive', 'deleted']) status?: CustomerStatusFilter;
  @ApiPropertyOptional({ enum: SEGMENTS })
  @IsOptional() @IsIn([...SEGMENTS]) segment?: Segment;
}

export class UpdateCustomerDto {
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MinLength(2) @MaxLength(100) name?: string;
  @ApiPropertyOptional({ type: String, nullable: true, example: '0551234567' })
  @IsOptional() @ValidateIf((_o, v) => v !== null) @Trim() @Matches(SAUDI_MOBILE) phone?: string | null;
  @ApiPropertyOptional({ description: 'false = account disabled and signed out everywhere' }) @IsOptional() @IsBoolean() active?: boolean;
}

export class CreateCustomerNoteDto {
  @ApiPropertyOptional() @Trim() @IsString() @MinLength(1) @MaxLength(2000) body!: string;
}

/**
 * Batch E: customer (CLIENT) directory for admins, newest first, paginated. Dashboard: one customer's page
 * (wallet, points, bookings summary, addresses, favourites, notes), edits and internal notes.
 * Writes use bookings:update (customer service) until a clients:update permission is added to the catalog.
 */
@ApiTags('customers')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('customers')
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  @Permissions('clients:read')
  @Get()
  @ApiOkResponse({ description: '{ items, total, page, pageSize }; never contains passwords, hashes or tokens' })
  @ApiValidationError()
  list(@Query() query: CustomerListQueryDto): Promise<CustomerPageDto> {
    return this.customers.list(query);
  }

  @Permissions('clients:read')
  @Get(':id')
  @ApiNotFoundError('CUSTOMER_NOT_FOUND')
  get(@Param('id') id: string): Promise<CustomerDetailDto> {
    return this.customers.get(id);
  }

  @Permissions('clients:update')
  @Patch(':id')
  @ApiValidationError()
  @ApiNotFoundError('CUSTOMER_NOT_FOUND')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateCustomerDto): Promise<CustomerDetailDto> {
    return this.customers.update(user, id, dto);
  }

  /** Confirms the email by hand; audited. Error: CUSTOMER_HAS_NO_EMAIL (409). */
  @Permissions('clients:update')
  @Post(':id/verify-email')
  @HttpCode(200)
  @ApiNotFoundError('CUSTOMER_NOT_FOUND')
  verifyEmail(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<CustomerDetailDto> {
    return this.customers.verifyEmail(user, id);
  }

  @Permissions('clients:read')
  @Get(':id/notes')
  notes(@Param('id') id: string): Promise<CustomerNoteDto[]> {
    return this.customers.listNotes(id);
  }

  @Permissions('clients:update')
  @Post(':id/notes')
  @ApiValidationError()
  @ApiNotFoundError('CUSTOMER_NOT_FOUND')
  addNote(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: CreateCustomerNoteDto): Promise<CustomerNoteDto> {
    return this.customers.addNote(user, id, dto.body);
  }

  @Permissions('clients:update')
  @Delete(':id/notes/:noteId')
  @HttpCode(204)
  @ApiNoContentResponse()
  @ApiNotFoundError('CUSTOMER_NOTE_NOT_FOUND')
  deleteNote(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('noteId') noteId: string): Promise<void> {
    return this.customers.deleteNote(user, id, noteId);
  }
}
