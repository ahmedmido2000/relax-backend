import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConflictResponse, ApiConsumes, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { PublicFormRateLimit } from '../common/rate-limit.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import {
  ContactFollowUpDto,
  ContactMessageDto,
  ContactMessageQueryDto,
  CreateContactMessageDto,
  MyContactMessageDto,
  CreateGiftCardOrderDto,
  GiftCardOrderDto,
  GiftCardOrderQueryDto,
  PutSiteContentDto,
  SiteContentDto,
  UpdateContactMessageDto,
  ReplyContactMessageDto,
  UpdateGiftCardOrderDto,
  UploadedImageDto,
} from './dto/site.dto.js';
import { SiteService } from './site.service.js';
import { MAX_IMAGE_BYTES, saveImage } from './uploads.js';

/** Site: anonymous storefront routes. Each form is limited to 5 submissions per 10 minutes per IP. */
@ApiTags('site')
@Public()
@Controller('public')
export class PublicSiteController {
  constructor(private readonly site: SiteService) {}

  /** "Contact us" form. Signed-in customers are linked automatically. */
  @PublicFormRateLimit()
  @Post('contact-messages')
  @ApiCreatedResponse({ schema: { properties: { id: { type: 'string' } } } })
  @ApiValidationError()
  createContactMessage(@Body() dto: CreateContactMessageDto, @CurrentUser() user?: AuthUser): Promise<{ id: string }> {
    return this.site.createContactMessage(dto, user);
  }

  /** Gift card request (paid with POST /public/gift-card-orders/:id/pay, or customer service contacts the sender to collect payment). */
  @PublicFormRateLimit()
  @Post('gift-card-orders')
  @ApiCreatedResponse({ schema: { properties: { id: { type: 'string' } } } })
  @ApiValidationError()
  createGiftCardOrder(@Body() dto: CreateGiftCardOrderDto, @CurrentUser() user?: AuthUser): Promise<{ id: string }> {
    return this.site.createGiftCardOrder(dto, user);
  }

  @Get('content')
  @ApiOkResponse({ type: [SiteContentDto] })
  listContent(): Promise<SiteContentDto[]> {
    return this.site.listContent();
  }

  /** Any content key; one never saved answers its empty default with updatedAt null. */
  @Get('content/:key')
  @ApiOkResponse({ type: SiteContentDto })
  @ApiNotFoundError('CONTENT_NOT_FOUND (unknown key)')
  getContent(@Param('key') key: string): Promise<SiteContentDto> {
    return this.site.getContent(key);
  }
}

/** Dashboard: the customer's own messages and complaints, with their status. */
@ApiTags('site')
@Roles('CLIENT')
@ApiAuthErrors()
@Controller('me/contact-messages')
export class MyContactMessagesController {
  constructor(private readonly site: SiteService) {}

  @Get()
  @ApiOkResponse({ type: [MyContactMessageDto] })
  list(@CurrentUser() user: AuthUser): Promise<MyContactMessageDto[]> {
    return this.site.listMyContactMessages(user.id);
  }

  /** Her answer in the conversation of one of her messages. */
  @Post(':id/reply')
  @HttpCode(200)
  @ApiOkResponse({ type: MyContactMessageDto })
  @ApiNotFoundError('CONTACT_MESSAGE_NOT_FOUND')
  @ApiValidationError()
  followUp(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: ContactFollowUpDto): Promise<MyContactMessageDto> {
    return this.site.customerFollowUp(user.id, id, dto.body);
  }
}

/** Site: the customer's own gift card requests. */
@ApiTags('site')
@Roles('CLIENT')
@ApiAuthErrors()
@Controller('me/gift-card-orders')
export class MyGiftCardOrdersController {
  constructor(private readonly site: SiteService) {}

  @Get()
  @ApiOkResponse({ type: [GiftCardOrderDto] })
  list(@CurrentUser() user: AuthUser): Promise<GiftCardOrderDto[]> {
    return this.site.listMyGiftCardOrders(user.id);
  }
}

/**
 * Site: admin routes behind the storefront features (used by the dashboard later). Permissions reuse the existing
 * catalog: messages = customer service (clients:read / bookings:update), gift card orders = gift-cards:*,
 * content = settings:update, image uploads = services:update.
 */
@ApiTags('site-admin')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller()
export class SiteAdminController {
  constructor(private readonly site: SiteService) {}

  @Permissions('clients:read')
  @Get('contact-messages')
  @ApiOkResponse({ type: [ContactMessageDto] })
  @ApiValidationError()
  listContactMessages(@Query() query: ContactMessageQueryDto): Promise<ContactMessageDto[]> {
    return this.site.listContactMessages(query);
  }

  @Permissions('bookings:update')
  @Patch('contact-messages/:id')
  @ApiOkResponse({ type: ContactMessageDto })
  @ApiValidationError()
  @ApiNotFoundError('CONTACT_MESSAGE_NOT_FOUND')
  updateContactMessage(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: UpdateContactMessageDto): Promise<ContactMessageDto> {
    return this.site.updateContactMessage(actor, id, dto);
  }

  /** Reply to the sender (stored, in-app notice, email). */
  @Permissions('bookings:update')
  @Post('contact-messages/:id/reply')
  @HttpCode(200)
  @ApiOkResponse({ type: ContactMessageDto })
  @ApiValidationError()
  @ApiNotFoundError('CONTACT_MESSAGE_NOT_FOUND')
  replyContactMessage(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: ReplyContactMessageDto): Promise<ContactMessageDto> {
    return this.site.replyContactMessage(actor, id, dto.reply);
  }

  @Permissions('gift-cards:read')
  @Get('gift-card-orders')
  @ApiOkResponse({ type: [GiftCardOrderDto] })
  @ApiValidationError()
  listGiftCardOrders(@Query() query: GiftCardOrderQueryDto): Promise<GiftCardOrderDto[]> {
    return this.site.listGiftCardOrders(query);
  }

  @Permissions('gift-cards:update')
  @Patch('gift-card-orders/:id')
  @ApiOkResponse({ type: GiftCardOrderDto })
  @ApiValidationError()
  @ApiNotFoundError('GIFT_CARD_ORDER_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'GIFT_CARD_ORDER_INVALID_TRANSITION' })
  updateGiftCardOrder(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() dto: UpdateGiftCardOrderDto): Promise<GiftCardOrderDto> {
    return this.site.updateGiftCardOrder(actor, id, dto);
  }

  /** After payment was collected: issues the gift card and links it. The response carries the card code once. */
  @Permissions('gift-cards:create')
  @Post('gift-card-orders/:id/issue')
  @HttpCode(200)
  @ApiOkResponse({ type: GiftCardOrderDto })
  @ApiNotFoundError('GIFT_CARD_ORDER_NOT_FOUND')
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'GIFT_CARD_ORDER_INVALID_TRANSITION' })
  issueGiftCard(@CurrentUser() actor: AuthUser, @Param('id') id: string): Promise<GiftCardOrderDto & { code: string }> {
    return this.site.issueGiftCard(actor, id);
  }

  /** Every content key as stored (banners include inactive and scheduled ones). */
  @Permissions('settings:read')
  @Get('site-content')
  @ApiOkResponse({ type: [SiteContentDto] })
  listAllContent(): Promise<SiteContentDto[]> {
    return this.site.listContent(false);
  }

  @Permissions('settings:update')
  @Put('site-content/:key')
  @ApiOkResponse({ type: SiteContentDto })
  @ApiValidationError()
  @ApiNotFoundError('CONTENT_NOT_FOUND (unknown key)')
  putContent(@CurrentUser() actor: AuthUser, @Param('key') key: string, @Body() dto: PutSiteContentDto): Promise<SiteContentDto> {
    return this.site.putContent(actor, key, dto);
  }

  /** multipart/form-data field `file`: JPEG, PNG or WebP up to 5 MB (checked by content, not by name). */
  @Permissions('services:update')
  @Post('uploads/images')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } } })
  @ApiCreatedResponse({ type: UploadedImageDto })
  @ApiValidationError()
  uploadImage(@UploadedFile() file?: { buffer: Buffer }): Promise<UploadedImageDto> {
    return saveImage(file?.buffer);
  }
}
