import { Module } from '@nestjs/common';
import { CallPresence } from './call-presence.js';
import { CutsController } from './cuts.controller.js';
import { CutsService } from './cuts.service.js';
import { ShootingService } from './shooting.service.js';
import { IceService } from './ice.service.js';
import { RoomController } from './room.controller.js';
import { RoomExpiryService } from './room-expiry.service.js';
import { RoomGateway } from './room.gateway.js';
import { RoomService } from './room.service.js';
import { VideoService } from './video.service.js';

@Module({
  controllers: [RoomController, CutsController],
  providers: [
    RoomService,
    RoomExpiryService,
    RoomGateway,
    CallPresence,
    ShootingService,
    CutsService,
    VideoService,
    IceService,
  ],
})
export class RoomModule {}
