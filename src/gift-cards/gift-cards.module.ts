import { Module } from '@nestjs/common';
import { WalletService } from '../wallet/wallet.service.js';
import { GiftCardsController, MyGiftCardsController } from './gift-cards.controller.js';
import { GiftCardsService } from './gift-cards.service.js';

@Module({ controllers: [GiftCardsController, MyGiftCardsController], providers: [GiftCardsService, WalletService], exports: [GiftCardsService] })
export class GiftCardsModule {}
