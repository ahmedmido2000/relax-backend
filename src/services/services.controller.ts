import { Body, Controller, Get, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiConflictResponse, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import { CreateServiceDto, ServiceDto, SetServiceBranchPricesDto, UpdateServiceDto } from './dto/service.dto.js';
import { ServicesService } from './services.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';

@ApiTags('services')
@Controller('services')
export class ServicesController {
  constructor(private readonly services: ServicesService) {}

  /** Public catalog: active services only; an admin token also returns inactive ones. Small table, not paginated. */
  @Public()
  @Get()
  @ApiOkResponse({ type: [ServiceDto] })
  list(@CurrentUser() user?: AuthUser): Promise<ServiceDto[]> {
    return this.services.list(user);
  }

  @Public()
  @Get(':id')
  @ApiOkResponse({ type: ServiceDto })
  @ApiNotFoundError('SERVICE_NOT_FOUND (also for inactive services unless the caller is an admin)')
  get(@Param('id') id: string, @CurrentUser() user?: AuthUser): Promise<ServiceDto> {
    return this.services.get(id, user);
  }

  /** Errors: SERVICE_ORIGINAL_PRICE_INVALID (400, originalPrice <= price), CATEGORY_NOT_FOUND (400), SERVICE_SLUG_TAKEN (409). */
  @Permissions('services:create')
  @Roles('ADMIN')
  @Post()
  @ApiCreatedResponse({ type: ServiceDto })
  @ApiValidationError()
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'SERVICE_SLUG_TAKEN' })
  @ApiAuthErrors()
  create(@Body() dto: CreateServiceDto): Promise<ServiceDto> {
    return this.services.create(dto);
  }

  /**
   * Partial update of service scalars + categoryId. Add-ons and highlights are read-only for now.
   * SERVICE_ORIGINAL_PRICE_INVALID (400) when the resulting originalPrice is set and not greater than the price.
   */
  @Permissions('services:update')
  @Roles('ADMIN')
  @Patch(':id')
  @ApiOkResponse({ type: ServiceDto })
  @ApiValidationError()
  @ApiNotFoundError('SERVICE_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'SERVICE_SLUG_TAKEN' })
  @ApiAuthErrors()
  update(@Param('id') id: string, @Body() dto: UpdateServiceDto): Promise<ServiceDto> {
    return this.services.update(id, dto);
  }

  /** Per-branch prices (replaces the list). BRANCH_NOT_FOUND (400) for an unknown branch. */
  @Permissions('services:update')
  @Roles('ADMIN')
  @Put(':id/branch-prices')
  @ApiOkResponse({ type: ServiceDto })
  @ApiValidationError()
  @ApiNotFoundError('SERVICE_NOT_FOUND')
  @ApiAuthErrors()
  setBranchPrices(@Param('id') id: string, @Body() dto: SetServiceBranchPricesDto): Promise<ServiceDto> {
    return this.services.setBranchPrices(id, dto.prices);
  }
}
