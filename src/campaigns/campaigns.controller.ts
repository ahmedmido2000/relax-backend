import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDateString, IsDefined, IsIn, IsOptional, IsString, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ApiAuthErrors, ApiValidationError } from '../common/swagger.js';
import { Trim } from '../common/validation.js';
import { SEGMENTS, type Segment } from '../customers/customer-segments.js';
import { MessagingService } from '../messaging/messaging.service.js';
import { Permissions } from '../rbac/permissions.decorator.js';
import { CAMPAIGN_CHANNELS, CampaignsService, type CampaignChannel, type CampaignDto } from './campaigns.service.js';

class CampaignAudienceDto {
  @ApiPropertyOptional({ enum: SEGMENTS }) @IsOptional() @IsIn(SEGMENTS) segment?: Segment;
  @ApiPropertyOptional() @IsOptional() @IsString() cityId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() serviceId?: string;
}
class AudienceBodyDto {
  @ApiProperty({ type: CampaignAudienceDto }) @IsDefined() @ValidateNested() @Type(() => CampaignAudienceDto) audience!: CampaignAudienceDto;
}
class CreateCampaignDto extends AudienceBodyDto {
  @ApiProperty() @Trim() @IsString() @MinLength(2) @MaxLength(80) name!: string;
  @ApiProperty({ enum: CAMPAIGN_CHANNELS }) @IsIn(CAMPAIGN_CHANNELS) channel!: CampaignChannel;
  @ApiProperty({ description: '{name} = first name' }) @Trim() @IsString() @MinLength(5) @MaxLength(1000) bodyAr!: string;
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MaxLength(1000) bodyEn?: string;
  @ApiPropertyOptional({ description: 'Omit to send now' }) @IsOptional() @IsDateString() scheduledAt?: string;
}

@ApiTags('Campaigns')
@Roles('ADMIN')
@ApiAuthErrors()
@Controller()
export class CampaignsController {
  constructor(private readonly campaigns: CampaignsService, private readonly messaging: MessagingService) {}

  @Permissions('clients:read') @Get('campaigns')
  list(): Promise<CampaignDto[]> { return this.campaigns.list(); }

  /** Which channels can send now, plus SMS / official WhatsApp counts for the last 30 days. */
  @Permissions('clients:read') @Get('campaigns/channels')
  async channels() { return { channels: this.campaigns.channels(), providers: this.messaging.status(), last30Days: await this.messaging.stats() }; }

  @Permissions('clients:read') @Post('campaigns/audience') @HttpCode(200) @ApiValidationError()
  audience(@Body() dto: AudienceBodyDto): Promise<{ count: number }> { return this.campaigns.audienceCount(dto.audience); }

  @Permissions('clients:update') @Post('campaigns') @ApiValidationError()
  create(@CurrentUser() u: AuthUser, @Body() dto: CreateCampaignDto): Promise<CampaignDto> { return this.campaigns.create(u, dto); }

  @Permissions('clients:update') @Post('campaigns/:id/cancel') @HttpCode(200)
  cancel(@CurrentUser() u: AuthUser, @Param('id') id: string): Promise<CampaignDto> { return this.campaigns.cancel(u, id); }
}
