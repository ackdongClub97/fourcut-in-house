import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  PayloadTooLargeException,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import { serveFile, StorageDisk } from '@nestjs/storage';
import type { Request, Response } from 'express';
import { bearer } from './bearer.js';
import { CutsService } from './cuts.service.js';
import { VideoService } from './video.service.js';

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_CLIP_BYTES = 20 * 1024 * 1024;

/** 사진이나 영상을 읽는다. 참가자인지 확인한 뒤에만 부르고, 너무 크면 도중에 멈춘다. */
async function readFile(req: Request, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new PayloadTooLargeException('파일이 너무 큽니다.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

@Controller('rooms/:code')
export class CutsController {
  constructor(
    @Inject(CutsService) private readonly cuts: CutsService,
    @Inject(VideoService) private readonly videos: VideoService,
    @Inject(StorageDisk) private readonly disk: StorageDisk,
  ) {}

  @Get('cuts')
  list(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
  ) {
    return this.cuts.list(code, bearer(authorization));
  }

  @Put('cuts/:cutNo/photo')
  @HttpCode(204)
  savePhoto(
    @Param('code') code: string,
    @Param('cutNo') cutNo: string,
    @Headers('authorization') authorization: string | undefined,
    @Req() req: Request,
  ) {
    return this.cuts.savePhoto(code, bearer(authorization), Number(cutNo), () =>
      readFile(req, MAX_PHOTO_BYTES),
    );
  }

  @Get('cuts/:cutNo/photos/:slotNo')
  async photo(
    @Param('code') code: string,
    @Param('cutNo') cutNo: string,
    @Param('slotNo') slotNo: string,
    @Headers('authorization') authorization: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = await this.cuts.photo(
      code,
      bearer(authorization),
      Number(slotNo),
      Number(cutNo),
    );
    return this.serve(key, req, res);
  }

  /** 내 사진을 모두 올렸다고 알린다. */
  @Post('uploaded')
  @HttpCode(204)
  uploaded(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
  ) {
    return this.cuts.finishUploading(code, bearer(authorization));
  }

  @Put('cuts/:cutNo/clip')
  @HttpCode(204)
  saveClip(
    @Param('code') code: string,
    @Param('cutNo') cutNo: string,
    @Headers('authorization') authorization: string | undefined,
    @Req() req: Request,
  ) {
    return this.videos.saveClip(
      code,
      bearer(authorization),
      Number(cutNo),
      () => readFile(req, MAX_CLIP_BYTES),
    );
  }

  /** 내 영상을 모두 올렸다고 알린다. */
  @Post('clips-uploaded')
  @HttpCode(204)
  clipsUploaded(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
  ) {
    return this.videos.finishClips(code, bearer(authorization));
  }

  /** 영상 저장을 눌렀다. 다 만들면 방 상태로 알린다. */
  @Post('video')
  @HttpCode(204)
  requestVideo(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
  ) {
    return this.videos.request(code, bearer(authorization));
  }

  @Get('video')
  async video(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = await this.videos.video(code, bearer(authorization));
    return this.serve(key, req, res);
  }

  @Put('pick')
  @HttpCode(204)
  preview(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ) {
    return this.cuts.preview(code, bearer(authorization), body);
  }

  @Post('pick')
  @HttpCode(200)
  confirm(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ) {
    return this.cuts.confirm(code, bearer(authorization), body);
  }

  @Put('background')
  saveBackground(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | undefined,
    @Req() req: Request,
  ) {
    return this.cuts.saveBackground(code, bearer(authorization), () =>
      readFile(req, MAX_PHOTO_BYTES),
    );
  }

  @Get('background/:id')
  async background(
    @Param('code') code: string,
    @Param('id') id: string,
    @Headers('authorization') authorization: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = await this.cuts.background(code, bearer(authorization), id);
    return this.serve(key, req, res);
  }

  /** 방이 만료된 뒤에 브라우저에 남지 않도록 저장하지 못하게 한다. */
  private serve(key: string, req: Request, res: Response) {
    return serveFile(this.disk, key, {
      req,
      res,
      disposition: 'inline',
      cacheControl: 'private, no-store',
    });
  }
}
