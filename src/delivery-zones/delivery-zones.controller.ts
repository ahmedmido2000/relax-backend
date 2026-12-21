import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsLatitude, IsLongitude, IsNumber, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiValidationError } from '../common/swagger.js';
import { Trim } from '../common/validation.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { DeliveryZonesService, type DeliveryZoneDto } from './delivery-zones.service.js';

class CreateZoneDto {
  @ApiProperty() @Trim() @IsString() @MinLength(2) @MaxLength(80) nameAr!: string;
  @ApiProperty() @IsString() branchId!: string;
  @ApiProperty() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(10000) fee!: number;
  @ApiProperty({ description: '[[lng, lat], ...] at least 3 points' }) @IsArray() polygon!: [number, number][];
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}
class UpdateZoneDto extends PartialType(CreateZoneDto) {}
class CheckDto {
  @ApiProperty() @IsString() branchId!: string;
  @ApiProperty() @Type(() => Number) @IsLatitude() lat!: number;
  @ApiProperty() @Type(() => Number) @IsLongitude() lng!: number;
}

@ApiTags('Delivery zones')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('delivery-zones')
export class DeliveryZonesController {
  constructor(private readonly zones: DeliveryZonesService) {}

  @Permissions('branches:read') @Get()
  list(): Promise<DeliveryZoneDto[]> { return this.zones.list(); }

  @Permissions('branches:read') @Get('map-config')
  mapConfig() { return this.zones.mapConfig(); }

  @Permissions('branches:read') @Get('check')
  check(@Query() q: CheckDto) { return this.zones.check(q.branchId, q.lat, q.lng); }

  @Permissions('branches:update') @Post() @ApiValidationError()
  create(@CurrentUser() u: AuthUser, @Body() dto: CreateZoneDto): Promise<DeliveryZoneDto> { return this.zones.create(u, dto); }

  @Permissions('branches:update') @Patch(':id') @ApiValidationError()
  update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: UpdateZoneDto): Promise<DeliveryZoneDto> { return this.zones.update(u, id, dto); }

  @Permissions('branches:update') @Delete(':id')
  remove(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.zones.remove(u, id); }
}
