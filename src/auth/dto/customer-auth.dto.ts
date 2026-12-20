import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { ASCII_EMAIL, NormalizeEmail, Trim } from '../../common/validation.js';
import { CUSTOMER_PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH } from '../password-policy.js';

const PASSWORD_DESCRIPTION = `${CUSTOMER_PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters, any characters`;

export class RegisterCustomerDto {
  @ApiProperty({ example: 'سارة أحمد' })
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @ApiProperty({ example: 'sara@example.com' })
  @NormalizeEmail()
  @IsEmail()
  @Matches(ASCII_EMAIL)
  @MaxLength(254)
  email!: string;

  @ApiProperty({ description: PASSWORD_DESCRIPTION })
  @IsString()
  @MinLength(CUSTOMER_PASSWORD_MIN_LENGTH)
  @MaxLength(PASSWORD_MAX_LENGTH)
  password!: string;
}

export class EmailOnlyDto {
  @ApiProperty({ example: 'sara@example.com' })
  @NormalizeEmail()
  @IsEmail()
  @Matches(ASCII_EMAIL)
  @MaxLength(254)
  email!: string;
}

/** Raw tokens are 43-character base64url strings (32 random bytes). */
export class TokenDto {
  @ApiProperty()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  token!: string;
}

export class ResetPasswordDto extends TokenDto {
  @ApiProperty({ description: PASSWORD_DESCRIPTION })
  @IsString()
  @MinLength(CUSTOMER_PASSWORD_MIN_LENGTH)
  @MaxLength(PASSWORD_MAX_LENGTH)
  newPassword!: string;
}

/** Same body for every outcome, so responses never reveal whether an account exists. */
export class AcceptedResponseDto {
  @ApiProperty({ example: true }) accepted!: true;
}
