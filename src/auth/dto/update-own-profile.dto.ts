import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/** A dashboard account edits its own name and sign-in email. Changing the email needs the current password. */
export class UpdateOwnProfileDto {
  @ApiProperty({ example: 'سارة الإدارية' })
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @ApiPropertyOptional({ example: 'admin@example.com' })
  @IsOptional()
  @IsEmail()
  @MaxLength(200)
  email?: string;

  @ApiPropertyOptional({ description: 'Required only when the email changes' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  currentPassword?: string;
}
