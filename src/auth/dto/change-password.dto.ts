import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { CUSTOMER_PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../password-policy.js';

export class ChangePasswordDto {
  @ApiProperty({ example: '********' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  currentPassword!: string;

  @ApiProperty({
    description: `Customers: ${CUSTOMER_PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters. Dashboard accounts: ${PASSWORD_MIN_LENGTH}+ with a letter and a digit (checked in the service by role).`,
  })
  @IsString()
  @MinLength(CUSTOMER_PASSWORD_MIN_LENGTH)
  @MaxLength(PASSWORD_MAX_LENGTH)
  newPassword!: string;
}
