import { CustomerNotificationsModule } from '../notifications/customer-notifications.module.js';
import { Module } from '@nestjs/common';
import { GiftCardsModule } from '../gift-cards/gift-cards.module.js';
import { MyContactMessagesController, MyGiftCardOrdersController, PublicSiteController, SiteAdminController } from './site.controller.js';
import { SiteService } from './site.service.js';

/** Site: contact messages, gift card requests, editable content and image uploads. */
@Module({
  imports: [GiftCardsModule, CustomerNotificationsModule],
  controllers: [PublicSiteController, MyContactMessagesController, MyGiftCardOrdersController, SiteAdminController],
  providers: [SiteService],
})
export class SiteModule {}
