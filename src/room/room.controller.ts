import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import { bearer } from './bearer.js';
import { IceService } from './ice.service.js';
import { RoomService } from './room.service.js';

/** 1: 블랙, 2: 화이트. 화면의 web/src/frames.ts와 같아야 한다. */
const FRAME_IDS = [1, 2];

function parseFrameId(body: { frameId?: unknown } | undefined): number {
  const frameId = body?.frameId;
  if (typeof frameId !== 'number' || !FRAME_IDS.includes(frameId)) {
    throw new BadRequestException('frameId는 1, 2 중 하나여야 합니다.');
  }
  return frameId;
}

@Controller('rooms')
export class RoomController {
  constructor(
    @Inject(RoomService) private readonly rooms: RoomService,
    @Inject(IceService) private readonly ice: IceService,
  ) {}

  @Post()
  create() {
    return this.rooms.create();
  }

  @Get(':code')
  get(@Param('code') code: string) {
    return this.rooms.get(code);
  }

  /** 통화를 연결할 때 쓰는 서버 주소. 참가자만 받을 수 있다. */
  @Get(':code/ice')
  async iceServers(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
  ) {
    const me = await this.rooms.findParticipant(code, bearer(authorization));
    return { iceServers: await this.ice.serversFor(me.id) };
  }

  @Post(':code/join')
  join(@Param('code') code: string) {
    return this.rooms.join(code);
  }

  @Post(':code/select')
  @HttpCode(200)
  select(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
  ) {
    return this.rooms.select(code, bearer(authorization));
  }

  @Put(':code/frame')
  chooseFrame(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: { frameId?: unknown } | undefined,
  ) {
    return this.rooms.chooseFrame(
      code,
      bearer(authorization),
      parseFrameId(body),
    );
  }

  @Post(':code/start')
  @HttpCode(200)
  start(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: { frameId?: unknown } | undefined,
  ) {
    return this.rooms.start(code, bearer(authorization), parseFrameId(body));
  }

  @Post(':code/leave')
  @HttpCode(200)
  leave(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
  ) {
    return this.rooms.leave(code, bearer(authorization));
  }
}
