import { Body, Controller, Get, HttpCode, Module, Param, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { Trim } from '../common/validation.js';
import { MAX_ORDER_DOCUMENT_BYTES, OrderLogService, type OrderLogDto } from './order-log.service.js';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { BookingsModule } from '../bookings/bookings.module.js';
import { ApiAuthErrors } from '../common/swagger.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { branchScope } from '../rbac/access.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { AddOrderItemDto, AdminCheckoutOrderDto, CheckoutOrderDto, CreditNoteInputDto, OrderDiscountDto, OrderPointsDto, OrderQueryDto, PayOrderDto, type OrderDto } from './orders.dto.js';
import { OrdersService } from './orders.service.js';

class OrderNoteDto {
  @Trim() @IsString() @MinLength(2) @MaxLength(2000) body!: string;
}

/** Stage 8: one order, several bookings (dashboard). */
@ApiTags('orders')
@ApiAuthErrors()
@Roles('ADMIN')
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService, private readonly logs: OrderLogService) {}

  /** The order's log: activity (audit of the order, its visits, payments and links), notifications, notes, documents. */
  @Permissions('bookings:read')
  @Get(':id/log')
  log(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<OrderLogDto> { return this.logs.log(id, branchScope(user.access, 'bookings:read')); }

  @Permissions('bookings:update')
  @Post(':id/notes')
  addNote(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: OrderNoteDto): Promise<OrderLogDto> { return this.logs.addNote(user, id, dto.body); }

  /** multipart/form-data field `file`: PDF, JPEG, PNG or WebP up to 10 MB (checked by content). Stored privately. */
  @Permissions('bookings:update')
  @Post(':id/documents')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_ORDER_DOCUMENT_BYTES, files: 1 } }))
  addDocument(@CurrentUser() user: AuthUser, @Param('id') id: string, @UploadedFile() file?: { buffer: Buffer; originalname?: string }): Promise<OrderLogDto> {
    return this.logs.addDocument(user, id, file);
  }

  @Permissions('bookings:read')
  @Get(':id/documents/:documentId')
  async document(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('documentId') documentId: string, @Res() res: Response): Promise<void> {
    const d = await this.logs.readDocument(id, documentId, branchScope(user.access, 'bookings:read'));
    res.setHeader('Content-Type', d.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `attachment; filename="document"; filename*=UTF-8''${encodeURIComponent(d.fileName)}`);
    res.send(d.data);
  }

  @Permissions('bookings:read')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query() q: OrderQueryDto): Promise<OrderDto[]> { return this.orders.list(q, branchScope(user.access, 'bookings:read')); }

  /** Orders per status, for the dashboard tabs. */
  @Permissions('bookings:read')
  @Get('counts')
  counts(@CurrentUser() user: AuthUser) { return this.orders.counts(branchScope(user.access, 'bookings:read')); }

  @Permissions('bookings:read')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<OrderDto> { return this.orders.get(id, branchScope(user.access, 'bookings:read')); }

  /** Several visits for one customer in one transaction (all or nothing). */
  @Permissions('bookings:create')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: AdminCheckoutOrderDto): Promise<OrderDto> { return this.orders.adminCheckout(user, dto); }

  /** Adds a visit to the order (refused once its invoice is issued). */
  @Permissions('bookings:create')
  @Post(':id/items')
  addItem(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: AddOrderItemDto): Promise<OrderDto> { return this.orders.addItem(user, id, dto); }

  /** Pays the order with the customer's loyalty points (oldest visit first). */
  @Permissions('payments:confirm')
  @Post(':id/points')
  payWithPoints(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: OrderPointsDto): Promise<OrderDto> { return this.orders.payWithPoints(user, id, dto); }

  /** Manual discount before the invoice, split across the unpaid visits. */
  @Permissions('payments:confirm')
  @Post(':id/discounts')
  discount(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: OrderDiscountDto): Promise<OrderDto> { return this.orders.discount(user, id, dto); }

  @Permissions('payments:confirm')
  @Post(':id/payments')
  pay(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: PayOrderDto): Promise<OrderDto> { return this.orders.pay(user, id, dto); }

  @Permissions('payments:confirm')
  @Post(':id/invoice')
  @HttpCode(200)
  invoice(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<OrderDto> { return this.orders.issueInvoice(user, id); }

  @Permissions('payments:confirm')
  @Post(':id/credit-notes')
  creditNote(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: CreditNoteInputDto): Promise<OrderDto> { return this.orders.creditNote(user, id, dto); }
}

/** Stage 8: the customer's checkout and her own orders. */
@ApiTags('orders')
@ApiAuthErrors()
@Roles('CLIENT')
@Controller('me/orders')
export class MyOrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get()
  list(@CurrentUser() user: AuthUser): Promise<OrderDto[]> { return this.orders.listOwn(user.id); }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<OrderDto> { return this.orders.getOwn(user.id, id); }

  /** Several visits in one request, one transaction (all or nothing). */
  @Post()
  checkout(@CurrentUser() user: AuthUser, @Body() dto: CheckoutOrderDto): Promise<OrderDto> { return this.orders.checkout(user, dto); }
}

@Module({
  imports: [BookingsModule, PaymentsModule],
  controllers: [OrdersController, MyOrdersController],
  providers: [OrdersService, OrderLogService],
})
export class OrdersModule {}
