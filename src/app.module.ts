import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { LocalDisk, StorageModule } from '@nestjs/storage';
import { DatabaseModule } from './database/database.module.js';
import { RoomModule } from './room/room.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    EventEmitterModule.forRoot(),
    // 찍은 사진을 두는 곳. 서버의 폴더이며 공개 주소가 없다.
    StorageModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        default: 'photos',
        disks: {
          photos: new LocalDisk({
            root: config.get('STORAGE_ROOT', 'storage'),
          }),
        },
      }),
    }),
    DatabaseModule,
    RoomModule,
  ],
})
export class AppModule {}
