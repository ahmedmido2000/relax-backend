import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiValidationError } from '../common/swagger.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { CartsService, type AbandonedCartDto } from './carts.service.js';

class CartLineDto {
  @ApiProperty({ enum: ['SERVICE', 'PACKAGE'] }) @IsIn(['SERVICE', 'PACKAGE']) type!: 'SERVICE' | 'PACKAGE';
  @ApiProperty() @IsString() @MaxLength(100) itemId!: string;
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(100, { each: true }) addonIds!: string[];
  @ApiProperty() @IsInt() @Min(0) @Max(20) quantity!: number;
}
export class SaveCartDto {
  @ApiProperty({ type: [CartLineDto] }) @IsArray() @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => CartLineDto) items!: CartLineDto[];
}
export class AbandonedQueryDto {
  @ApiPropertyOptional({ default: 60 }) @IsOptional() @Type(() => Number) @IsInt() @Min(5) @Max(60 * 24 * 30) olderThanMinutes?: number;
}

/** The signed-in customer's cart, kept on the server so the team can follow up on carts left behind. */
@ApiTags('carts')
@Roles('CLIENT')
@ApiAuthErrors()
@Controller('me/cart')
export class MyCartController {
  constructor(private readonly carts: CartsService) {}

  @Put()
  @ApiValidationError()
  save(@CurrentUser() user: AuthUser, @Body() dto: SaveCartDto) {
    return this.carts.save(user.id, dto.items);
  }
}

@ApiTags('carts')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('abandoned-carts')
export class AbandonedCartsController {
  constructor(private readonly carts: CartsService) {}

  @Permissions('clients:read')
  @Get()
  list(@Query() q: AbandonedQueryDto): Promise<AbandonedCartDto[]> {
    return this.carts.abandoned(q.olderThanMinutes ?? 60);
  }

  @Permissions('clients:update')
  @Post(':userId/contacted')
  @HttpCode(204)
  contacted(@CurrentUser() user: AuthUser, @Param('userId') userId: string): Promise<void> {
    return this.carts.markContacted(user, userId);
  }
}
