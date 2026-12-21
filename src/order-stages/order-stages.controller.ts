import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError } from '../common/swagger.js';
import { branchScope } from '../rbac/access.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import {
  BookingStageChangeDto, CreateOrderStageDto, OrderStageDto, ReorderOrderStagesDto, SetBookingStageDto, UpdateOrderStageDto,
} from './order-stages.dto.js';
import { OrderStagesService } from './order-stages.service.js';

/** Dashboard: the team's own order stages. Reading needs bookings:read; changing them bookings:update. */
@ApiTags('order-stages')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('order-stages')
export class OrderStagesController {
  constructor(private readonly stages: OrderStagesService) {}

  @Permissions('bookings:read')
  @Get()
  @ApiOkResponse({ type: [OrderStageDto] })
  list(@CurrentUser() user: AuthUser): Promise<OrderStageDto[]> {
    return this.stages.list(branchScope(user.access, 'bookings:read'));
  }

  @Permissions('bookings:update')
  @Post()
  @ApiCreatedResponse({ type: OrderStageDto })
  @ApiValidationError()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateOrderStageDto): Promise<OrderStageDto> {
    return this.stages.create(user, dto);
  }

  @Permissions('bookings:update')
  @Put('order')
  @ApiOkResponse({ type: [OrderStageDto] })
  @ApiValidationError()
  reorder(@CurrentUser() user: AuthUser, @Body() dto: ReorderOrderStagesDto): Promise<OrderStageDto[]> {
    return this.stages.reorder(user, dto.ids);
  }

  @Permissions('bookings:update')
  @Patch(':id')
  @ApiOkResponse({ type: OrderStageDto })
  @ApiValidationError()
  @ApiNotFoundError('ORDER_STAGE_NOT_FOUND')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateOrderStageDto): Promise<OrderStageDto> {
    return this.stages.update(user, id, dto);
  }

  @Permissions('bookings:update')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Deleted; its bookings now have no stage' })
  @ApiNotFoundError('ORDER_STAGE_NOT_FOUND')
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.stages.remove(user, id);
  }
}

@ApiTags('order-stages')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller('bookings')
export class BookingStageController {
  constructor(private readonly stages: OrderStagesService) {}

  @Permissions('bookings:update')
  @Patch(':id/stage')
  @ApiOkResponse({ description: '{ stageId }' })
  @ApiValidationError()
  @ApiNotFoundError('BOOKING_NOT_FOUND or ORDER_STAGE_NOT_FOUND')
  setStage(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: SetBookingStageDto): Promise<{ stageId: string | null }> {
    return this.stages.setBookingStage(user, id, dto.stageId, branchScope(user.access, 'bookings:update'));
  }

  @Permissions('bookings:read')
  @Get(':id/stage-history')
  @ApiOkResponse({ type: [BookingStageChangeDto] })
  @ApiNotFoundError('BOOKING_NOT_FOUND')
  history(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<BookingStageChangeDto[]> {
    return this.stages.history(id, branchScope(user.access, 'bookings:read'));
  }
}
