import { Body, Controller, Get, Header, HttpCode, HttpStatus, Param, Post, Put } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError } from '../common/swagger.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { CustomerInsightsService, type CustomerInsightsDto, type DuplicateGroupDto, type ImportResultDto } from './customer-insights.service.js';
import type { SegmentSettings } from './customer-segments.js';

export class SegmentSettingsDto {
  @ApiPropertyOptional({ example: 90 }) @IsOptional() @IsInt() @Min(7) @Max(730) atRiskDays?: number;
  @ApiPropertyOptional({ example: 180 }) @IsOptional() @IsInt() @Min(14) @Max(1095) lostDays?: number;
  @ApiPropertyOptional({ example: 30 }) @IsOptional() @IsInt() @Min(1) @Max(365) newDays?: number;
  @ApiPropertyOptional({ example: 10 }) @IsOptional() @IsInt() @Min(1) @Max(50) vipTopPercent?: number;
}
export class MergeCustomersDto {
  /** The account that stays; everything of :id moves to it and :id is closed. */
  @ApiProperty() @IsString() @MaxLength(100) targetId!: string;
}
export class ImportCustomerRowDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) email?: string;
}
export class ImportCustomersDto {
  @ApiProperty({ type: [ImportCustomerRowDto] }) @IsArray() @ArrayMaxSize(2000) @ValidateNested({ each: true }) @Type(() => ImportCustomerRowDto) rows!: ImportCustomerRowDto[];
}

/** Dashboard: customer segments and KPIs, duplicates and merging, CSV export and import. */
@ApiTags('customers')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('customer-insights')
export class CustomerInsightsController {
  constructor(private readonly insights: CustomerInsightsService) {}

  @Permissions('clients:read')
  @Get()
  @ApiOkResponse({ description: 'Segments with counts and revenue share, KPIs, and the segment settings' })
  overview(): Promise<CustomerInsightsDto> {
    return this.insights.overview();
  }

  @Permissions('settings:update')
  @Put('settings')
  @ApiValidationError()
  setSettings(@CurrentUser() actor: AuthUser, @Body() dto: SegmentSettingsDto): Promise<SegmentSettings> {
    return this.insights.setSettings(actor, dto);
  }

  @Permissions('clients:read')
  @Get('duplicates')
  duplicates(): Promise<DuplicateGroupDto[]> {
    return this.insights.duplicates();
  }

  /** Closes :id after moving all its records to targetId. Cannot be undone. */
  @Permissions('bookings:update')
  @Post(':id/merge')
  @HttpCode(HttpStatus.OK)
  @ApiNotFoundError('CUSTOMER_NOT_FOUND')
  @ApiValidationError()
  merge(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: MergeCustomersDto) {
    return this.insights.merge(actor, id, dto.targetId);
  }

  @Permissions('clients:read')
  @Get('export.csv')
  @Header('content-type', 'text/csv; charset=utf-8')
  @Header('content-disposition', 'attachment; filename="customers.csv"')
  exportCsv(): Promise<string> {
    return this.insights.exportCsv();
  }

  @Permissions('bookings:update')
  @Post('import')
  @HttpCode(HttpStatus.OK)
  @ApiValidationError()
  import(@CurrentUser() actor: AuthUser, @Body() dto: ImportCustomersDto): Promise<ImportResultDto> {
    return this.insights.import(actor, dto.rows);
  }
}
