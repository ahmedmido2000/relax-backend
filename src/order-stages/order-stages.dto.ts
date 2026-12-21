import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { Trim } from '../common/validation.js';

/** Stage colours the dashboard knows (tokens, not CSS). */
export const STAGE_COLORS = ['gray', 'gold', 'blue', 'green', 'orange', 'red', 'purple'] as const;
export type StageColor = (typeof STAGE_COLORS)[number];

export class CreateOrderStageDto {
  @ApiProperty({ example: 'بالطريق' }) @Trim() @IsString() @MinLength(2) @MaxLength(40) nameAr!: string;
  @ApiPropertyOptional({ enum: STAGE_COLORS }) @IsOptional() @IsIn(STAGE_COLORS) color?: StageColor;
  /** The start stage: every new booking gets it (only one; setting it clears the others). */
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isStart?: boolean;
}

export class UpdateOrderStageDto {
  @ApiPropertyOptional() @IsOptional() @Trim() @IsString() @MinLength(2) @MaxLength(40) nameAr?: string;
  @ApiPropertyOptional({ enum: STAGE_COLORS }) @IsOptional() @IsIn(STAGE_COLORS) color?: StageColor;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isStart?: boolean;
}

export class ReorderOrderStagesDto {
  @ApiProperty({ type: [String], description: 'Every stage id, in the new order' })
  @IsArray() @ArrayMaxSize(50) @ArrayUnique() @IsString({ each: true }) @MaxLength(100, { each: true })
  ids!: string[];
}

export class SetBookingStageDto {
  /** A stage id, or null for no stage. */
  @ApiProperty({ type: String, nullable: true }) @ValidateIf((o: SetBookingStageDto) => o.stageId !== null) @IsString() @MaxLength(100) stageId!: string | null;
}

export class OrderStageDto {
  @ApiProperty() id!: string;
  @ApiProperty() nameAr!: string;
  @ApiProperty({ enum: STAGE_COLORS }) color!: string;
  @ApiProperty() sortOrder!: number;
  @ApiProperty() isStart!: boolean;
  @ApiProperty({ description: 'Bookings now in this stage' }) bookingsCount!: number;
}

export class BookingStageChangeDto {
  @ApiProperty() id!: string;
  @ApiProperty({ type: String, nullable: true }) fromNameAr!: string | null;
  @ApiProperty({ type: String, nullable: true }) toNameAr!: string | null;
  @ApiProperty() actorUserId!: string;
  @ApiProperty({ type: String, nullable: true }) actorName!: string | null;
  @ApiProperty() createdAt!: string;
}
