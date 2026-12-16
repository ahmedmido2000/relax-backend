import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Res } from '@nestjs/common';
import { ApiConflictResponse, ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { AuthUserDto } from '../auth/dto/auth-user.dto.js';
import { clearSessionCookie } from '../auth/session-cookie.js';
import { ApiAuthErrors, ApiNotFoundError, ApiValidationError, ErrorResponseDto } from '../common/swagger.js';
import { AccountService } from './account.service.js';
import { AddFavoriteDto, AddressDto, CreateAddressDto, DeleteAccountDto, FavoriteDto, UpdateAddressDto, UpdateProfileDto } from './dto/account.dto.js';

/** Site: the signed-in customer's own profile, addresses and favourites. */
@ApiTags('account')
@Roles('CLIENT')
@ApiAuthErrors()
@Controller('me')
export class AccountController {
  constructor(private readonly account: AccountService) {}

  /** Name and Saudi mobile. Errors: PHONE_TAKEN (409). */
  @Patch('profile')
  @ApiOkResponse({ type: AuthUserDto })
  @ApiValidationError()
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'PHONE_TAKEN' })
  updateProfile(@CurrentUser() user: AuthUser, @Body() dto: UpdateProfileDto): Promise<AuthUserDto> {
    return this.account.updateProfile(user.id, dto);
  }

  /**
   * Deletes the account (password required) and signs out. Personal data is cleared; bookings stay anonymised.
   * Errors: AUTH_CURRENT_PASSWORD_INVALID (400), ACCOUNT_HAS_ACTIVE_BOOKINGS (409, details.count),
   * ACCOUNT_HAS_OPEN_BALANCE (409, details.unpaidBookings / walletBalance).
   */
  @Post('delete-account')
  @HttpCode(204)
  @ApiNoContentResponse()
  @ApiValidationError()
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'ACCOUNT_HAS_ACTIVE_BOOKINGS, ACCOUNT_HAS_OPEN_BALANCE' })
  async deleteAccount(@CurrentUser() user: AuthUser, @Body() dto: DeleteAccountDto, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.account.deleteAccount(user.id, dto.password);
    clearSessionCookie(res);
  }

  @Get('addresses')
  @ApiOkResponse({ type: [AddressDto] })
  listAddresses(@CurrentUser() user: AuthUser): Promise<AddressDto[]> {
    return this.account.listAddresses(user.id);
  }

  /** Errors: CITY_NOT_FOUND / NEIGHBORHOOD_NOT_FOUND (400), ADDRESS_LIMIT_REACHED (409, max 10). */
  @Post('addresses')
  @ApiCreatedResponse({ type: AddressDto })
  @ApiValidationError()
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'ADDRESS_LIMIT_REACHED' })
  createAddress(@CurrentUser() user: AuthUser, @Body() dto: CreateAddressDto): Promise<AddressDto> {
    return this.account.createAddress(user.id, dto);
  }

  @Patch('addresses/:id')
  @ApiOkResponse({ type: AddressDto })
  @ApiValidationError()
  @ApiNotFoundError('ADDRESS_NOT_FOUND')
  updateAddress(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateAddressDto): Promise<AddressDto> {
    return this.account.updateAddress(user.id, id, dto);
  }

  /** Deleting the default makes the oldest remaining address the default. Past bookings keep their address copy. */
  @Delete('addresses/:id')
  @HttpCode(204)
  @ApiNoContentResponse()
  @ApiNotFoundError('ADDRESS_NOT_FOUND')
  deleteAddress(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    return this.account.deleteAddress(user.id, id);
  }

  @Get('favorites')
  @ApiOkResponse({ type: [FavoriteDto] })
  listFavorites(@CurrentUser() user: AuthUser): Promise<FavoriteDto[]> {
    return this.account.listFavorites(user.id);
  }

  /** Idempotent; returns the whole list. Errors: FAVORITE_ITEM_NOT_FOUND (404). */
  @Post('favorites')
  @HttpCode(200)
  @ApiOkResponse({ type: [FavoriteDto] })
  @ApiValidationError()
  @ApiNotFoundError('FAVORITE_ITEM_NOT_FOUND')
  addFavorite(@CurrentUser() user: AuthUser, @Body() dto: AddFavoriteDto): Promise<FavoriteDto[]> {
    return this.account.addFavorite(user.id, dto);
  }

  /** `:id` = the favourite id or the service/package id. */
  @Delete('favorites/:id')
  @HttpCode(204)
  @ApiNoContentResponse()
  @ApiNotFoundError('FAVORITE_NOT_FOUND')
  removeFavorite(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    return this.account.removeFavorite(user.id, id);
  }
}
