import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEmail, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { SAUDI_MOBILE } from '../../account/dto/account.dto.js';

/** A Saudi mobile or an email (which one must match `channel`: checked in LoginCodeService). */
const LOGIN_ADDRESS = new RegExp(`${SAUDI_MOBILE.source}|^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$`);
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

/** Always the full cooldown, never the time really left: that would tell whether the email has an account. */
export class ResendAcceptedDto extends AcceptedResponseDto {
  @ApiProperty({ example: 60, description: 'Seconds to wait before asking again' }) retryAfterSeconds!: number;
}

/** POST /auth/code/request: where to send a sign-in code. */
/** Create account by code: the customer's details, sent with the code request and again with the code. */
export class CodeSignUpProfileDto {
  @ApiProperty({ example: 'نورة' }) @Trim() @IsString() @MinLength(2) @MaxLength(50) firstName!: string;
  @ApiProperty({ example: 'العتيبي' }) @Trim() @IsString() @MinLength(2) @MaxLength(50) lastName!: string;
  @ApiProperty({ example: 'noura@example.com' }) @NormalizeEmail() @IsEmail() @Matches(ASCII_EMAIL) @MaxLength(254) email!: string;
  @ApiProperty({ example: '0551234567' }) @IsString() @Matches(SAUDI_MOBILE) phone!: string;
}

export class RequestLoginCodeDto {
  @ApiProperty({ enum: ['EMAIL', 'PHONE'] }) @IsIn(['EMAIL', 'PHONE']) channel!: 'EMAIL' | 'PHONE';
  @ApiProperty({ required: false, type: CodeSignUpProfileDto, description: 'Present = create an account (value must be its email or phone); absent = sign in to an existing account.' })
  @IsOptional() @ValidateNested() @Type(() => CodeSignUpProfileDto)
  profile?: CodeSignUpProfileDto;
  @ApiProperty({ example: '0551234567', description: 'An email, or a Saudi mobile' })
  @IsString() @MaxLength(254)
  @Matches(LOGIN_ADDRESS)
  value!: string;
}

/** POST /auth/code/verify: the 4-digit code that was sent. */
export class VerifyLoginCodeDto extends RequestLoginCodeDto {
  @ApiProperty({ example: '1234' }) @Matches(/^\d{4}$/) code!: string;
}
