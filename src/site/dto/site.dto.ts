import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsEnum, IsIn, IsNumber, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { SAUDI_MOBILE } from '../../account/dto/account.dto.js';
import { Trim } from '../../common/validation.js';
import { ContactMessageKind, ContactMessageStatus, GiftCardOrderStatus } from '../../generated/prisma/enums.js';

/** Hidden "website" field of the forms: humans leave it empty; bots that fill it get a normal-looking answer and nothing is stored. */
const Honeypot = () => ApiPropertyOptional({ description: 'Leave empty (spam trap)' });

export class CreateContactMessageDto {
  @ApiProperty({ example: 'نورة' }) @Trim() @IsString() @MinLength(2) @MaxLength(100) name!: string;
  @ApiProperty({ example: '0551234567' }) @Trim() @Matches(SAUDI_MOBILE) phone!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null && v !== '') @Trim() @IsEmail() @MaxLength(200) email?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, example: 'استفسار عن الباقات' }) @IsOptional() @ValidateIf((_o, v) => v !== null) @Trim() @IsString() @MaxLength(150) subject?: string | null;
  @ApiProperty({ example: 'أرغب في معرفة المواعيد المتاحة يوم الجمعة' }) @Trim() @IsString() @MinLength(5) @MaxLength(2000) message!: string;
  /** Dashboard: a complaint instead of a question. */
  @ApiPropertyOptional({ enum: ContactMessageKind, default: 'INQUIRY' }) @IsOptional() @IsEnum(ContactMessageKind) kind?: ContactMessageKind;
  /** Signed-in customers only: the booking the complaint is about (must be hers). */
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(100) bookingId?: string;
  @Honeypot() @IsOptional() @IsString() @MaxLength(200) website?: string;
}

export class ContactThreadEntryDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ['ADMIN', 'CUSTOMER'] }) authorRole!: 'ADMIN' | 'CUSTOMER';
  @ApiProperty() body!: string;
  @ApiProperty() createdAt!: string;
}

export class ContactMessageDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() phone!: string;
  @ApiProperty({ type: String, nullable: true }) email!: string | null;
  @ApiProperty({ type: String, nullable: true }) subject!: string | null;
  @ApiProperty() message!: string;
  @ApiProperty({ enum: ContactMessageStatus }) status!: ContactMessageStatus;
  @ApiProperty({ type: String, nullable: true }) adminNote!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Set when sent by a signed-in customer' }) customerId!: string | null;
  @ApiProperty({ type: Number, nullable: true, description: 'Number of the booking it is about' }) orderNumber!: number | null;
  @ApiProperty({ enum: ContactMessageKind }) kind!: ContactMessageKind;
  @ApiProperty({ type: String, nullable: true }) bookingId!: string | null;
  @ApiProperty() createdAt!: string;
  @ApiProperty({ type: String, nullable: true }) reply!: string | null;
  @ApiProperty({ type: String, nullable: true }) repliedAt!: string | null;
  @ApiProperty({ type: () => [ContactThreadEntryDto], description: 'Conversation after the first message, oldest first' }) thread!: ContactThreadEntryDto[];
}

/** The customer's own view of her messages / complaints (no internal admin note). */
export class MyContactMessageDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ContactMessageKind }) kind!: ContactMessageKind;
  @ApiProperty({ type: String, nullable: true }) subject!: string | null;
  @ApiProperty() message!: string;
  @ApiProperty({ type: String, nullable: true }) bookingId!: string | null;
  @ApiProperty({ enum: ContactMessageStatus }) status!: ContactMessageStatus;
  @ApiProperty() createdAt!: string;
  @ApiProperty({ type: String, nullable: true }) reply!: string | null;
  @ApiProperty({ type: String, nullable: true }) repliedAt!: string | null;
  @ApiProperty({ type: () => [ContactThreadEntryDto], description: 'Conversation after the first message, oldest first' }) thread!: ContactThreadEntryDto[];
}

export class ContactMessageQueryDto {
  @ApiPropertyOptional({ enum: ContactMessageStatus }) @IsOptional() @IsEnum(ContactMessageStatus) status?: ContactMessageStatus;
  @ApiPropertyOptional({ enum: ContactMessageKind }) @IsOptional() @IsEnum(ContactMessageKind) kind?: ContactMessageKind;
}

export class ReplyContactMessageDto {
  @ApiProperty({ maxLength: 2000 }) @Trim() @IsString() @MinLength(2) @MaxLength(2000) reply!: string;
}

export class UpdateContactMessageDto {
  @ApiPropertyOptional({ enum: ContactMessageStatus }) @IsOptional() @IsEnum(ContactMessageStatus) status?: ContactMessageStatus;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @Trim() @IsString() @MaxLength(1000) adminNote?: string | null;
}

/** Gift card amounts offered on the site; any whole amount in range is accepted. */
export const GIFT_CARD_ORDER_MIN = 100;
export const GIFT_CARD_ORDER_MAX = 5000;

export class CreateGiftCardOrderDto {
  @ApiProperty({ example: 500, description: `SAR, whole riyals, ${GIFT_CARD_ORDER_MIN}-${GIFT_CARD_ORDER_MAX}` })
  @IsNumber({ maxDecimalPlaces: 0 }) @Min(GIFT_CARD_ORDER_MIN) @Max(GIFT_CARD_ORDER_MAX) amount!: number;
  @ApiProperty() @Trim() @IsString() @MinLength(2) @MaxLength(100) senderName!: string;
  @ApiProperty({ example: '0551234567' }) @Trim() @Matches(SAUDI_MOBILE) senderPhone!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null && v !== '') @Trim() @IsEmail() @MaxLength(200) senderEmail?: string | null;
  @ApiProperty() @Trim() @IsString() @MinLength(2) @MaxLength(100) recipientName!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null && v !== '') @Trim() @Matches(SAUDI_MOBILE) recipientPhone?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @Trim() @IsString() @MaxLength(500) message?: string | null;
  @Honeypot() @IsOptional() @IsString() @MaxLength(200) website?: string;
}

export class GiftCardOrderDto {
  @ApiProperty() id!: string;
  @ApiProperty({ description: 'SAR' }) amount!: number;
  @ApiProperty() senderName!: string;
  @ApiProperty() senderPhone!: string;
  @ApiProperty({ type: String, nullable: true }) senderEmail!: string | null;
  @ApiProperty() recipientName!: string;
  @ApiProperty({ type: String, nullable: true }) recipientPhone!: string | null;
  @ApiProperty({ type: String, nullable: true }) message!: string | null;
  @ApiProperty({ enum: GiftCardOrderStatus }) status!: GiftCardOrderStatus;
  @ApiProperty({ type: String, nullable: true, description: 'Admin only: the issued gift card' }) giftCardId!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Admin only' }) adminNote!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Paid online' }) paidAt!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: ['CARD', 'TABBY'] }) paidMethod!: string | null;
  @ApiProperty() createdAt!: string;
}

export class GiftCardOrderQueryDto {
  @ApiPropertyOptional({ enum: GiftCardOrderStatus }) @IsOptional() @IsEnum(GiftCardOrderStatus) status?: GiftCardOrderStatus;
}

export class UpdateGiftCardOrderDto {
  @ApiPropertyOptional({ enum: ['CANCELLED'], description: 'Only REQUESTED -> CANCELLED here; issuing uses POST /gift-card-orders/:id/issue' })
  @IsOptional() @IsIn(['CANCELLED']) status?: 'CANCELLED';
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @Trim() @IsString() @MaxLength(1000) adminNote?: string | null;
}

/** Content keys the storefront reads. */
export const CONTENT_KEYS = ['faq', 'page:about', 'page:privacy', 'page:terms', 'page:cancellation', 'banners', 'home', 'contact', 'business'] as const;
export type ContentKey = (typeof CONTENT_KEYS)[number];

export class SiteContentDto {
  @ApiProperty({ enum: CONTENT_KEYS }) key!: ContentKey;
  @ApiProperty({ description: 'faq: { items: [{ id, category, question, answer }] }; page:*: { titleAr, subtitleAr, sections: [{ heading, body }] }' })
  bodyAr!: Record<string, unknown>;
  @ApiProperty({ type: Object, nullable: true }) bodyEn!: Record<string, unknown> | null;
  @ApiProperty({ type: String, nullable: true, description: 'null: never saved, bodyAr is the empty default' }) updatedAt!: string | null;
}

export class PutSiteContentDto {
  @ApiProperty() @IsObject() bodyAr!: Record<string, unknown>;
  @ApiPropertyOptional({ type: Object, nullable: true }) @IsOptional() @ValidateIf((_o, v) => v !== null) @IsObject() bodyEn?: Record<string, unknown> | null;
}

export class UploadedImageDto {
  @ApiProperty({ example: '/api/v1/uploads/images/ckx.jpg', description: 'Use as imageUrl on services, packages and categories' }) url!: string;
  @ApiProperty() bytes!: number;
  @ApiProperty({ example: 'image/jpeg' }) contentType!: string;
}

export class ContactFollowUpDto {
  @ApiProperty({ minLength: 2, maxLength: 2000 }) @Trim() @IsString() @MinLength(2) @MaxLength(2000) body!: string;
}
