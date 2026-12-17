import { Global, Module } from '@nestjs/common';
import { WhatsAppController } from './whatsapp.controller.js';
import { WhatsAppService } from './whatsapp.service.js';

/** WhatsApp Lite: global so notifiers can send through it. */
@Global()
@Module({ controllers: [WhatsAppController], providers: [WhatsAppService], exports: [WhatsAppService] })
export class WhatsAppModule {}
