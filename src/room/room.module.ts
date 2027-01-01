import { Module } from '@nestjs/common';
import { RoomController } from './room.controller.js';
import { RoomExpiryService } from './room-expiry.service.js';
import { RoomGateway } from './room.gateway.js';
import { RoomService } from './room.service.js';

@Module({
  controllers: [RoomController],
  providers: [RoomService, RoomExpiryService, RoomGateway],
})
export class RoomModule {}
