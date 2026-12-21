import { Module } from '@nestjs/common';
import { SessionPacksController } from './session-packs.controller.js';
import { SessionPacksService } from './session-packs.service.js';

@Module({ controllers: [SessionPacksController], providers: [SessionPacksService] })
export class SessionPacksModule {}
