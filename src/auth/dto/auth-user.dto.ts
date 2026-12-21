import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UserRole } from '../../generated/prisma/enums.js';

/** Mirrors the frontend `UserAccount` shape (minus mock-only fields). */
export class AuthUserDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) email!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) phone!: string | null;
  @ApiProperty({ enum: UserRole }) role!: UserRole;
  @ApiProperty({ description: 'W2: true until a temporary password has been changed (POST /auth/change-password)' })
  mustChangePassword!: boolean;
  @ApiProperty({ description: 'P2: true once the email address was verified (required for CLIENT accounts)' })
  emailVerified!: boolean;
  @ApiProperty({ description: 'True once the mobile was verified with a sign-in code' })
  phoneVerified!: boolean;
  @ApiProperty({ description: 'Customer turned off marketing campaigns' })
  marketingOptOut!: boolean;
}

/** What the browser receives: the token itself travels only in the httpOnly session cookie. */
export class SessionResponseDto {
  @ApiProperty({ example: '12h' }) expiresIn!: string;
  @ApiProperty({ type: AuthUserDto }) user!: AuthUserDto;
}

export class LogoutResponseDto {
  @ApiProperty({ example: true }) signedOut!: true;
}

/** Service result (token included); the controller moves the token into the cookie. */
export class LoginResponseDto {
  @ApiProperty() accessToken!: string;
  @ApiProperty({ example: '12h' }) expiresIn!: string;
  @ApiProperty({ type: AuthUserDto }) user!: AuthUserDto;
}
