import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { StorageDisk } from '@nestjs/storage';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DB_POOL } from '../database/database.module.js';
import { CallPresence } from './call-presence.js';
import { clipFormat, composeVideo } from './compose-video.js';
import type { Source } from './compose-video.js';
import { CutsService, photoKey, roomFolder } from './cuts.service.js';
import type { Pick } from './pick.js';
import { ROOM_CHANGED } from './room.events.js';
import { SHOT_COUNT } from './shooting.service.js';

/** 영상을 만들어 달라고 했는데 아직 올리는 중인 영상을 기다리는 시간. 지나면 그 칸은 사진으로 채운다. */
const WAIT_CONNECTED_SECONDS = 3 * 60;
const WAIT_DISCONNECTED_SECONDS = 20;
const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 150_000;
/** 만드는 중에 서버가 꺼지면 이 시간 뒤에 다시 만든다. TIMEOUT_MS보다 길어야 한다. */
const LOCK_SECONDS = 180;

const CAN_SEND = `r.status IN ('UPLOADING', 'PICKING', 'COMPOSING') AND r.video_attempts = 0`;

const clipKey = (code: string, slotNo: number, cutNo: number) =>
  `${roomFolder(code)}${slotNo}-${cutNo}.clip`;
const videoKey = (code: string, id: string) =>
  `${roomFolder(code)}video-${id}.mp4`;

interface Job {
  id: number;
  code: string;
  frameId: number;
  pick: Pick;
  attempt: number;
}

/** 참가자들의 영상을 모아, 고른 4컷으로 네컷 영상을 만든다. */
@Injectable()
export class VideoService implements OnModuleDestroy {
  private readonly logger = new Logger(VideoService.name);
  private readonly closing = new AbortController();
  /** 서버의 힘을 다 쓰지 않도록 한 번에 하나만 만든다. */
  private working: Promise<void> | undefined;

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(EventEmitter2) private readonly events: EventEmitter2,
    @Inject(CallPresence) private readonly calls: CallPresence,
    @Inject(CutsService) private readonly cuts: CutsService,
    @Inject(StorageDisk) private readonly disk: StorageDisk,
  ) {}

  async onModuleDestroy() {
    this.closing.abort();
    await this.idle();
  }

  /** 만들고 있는 영상이 끝날 때까지 기다린다. */
  async idle() {
    await this.working;
  }

  /** 한 컷의 영상을 받는다. 같은 컷을 다시 보내도 처음 것만 남는다. */
  async saveClip(
    code: string,
    token: string,
    cutNo: number,
    readBody: () => Promise<Buffer>,
  ) {
    if (!Number.isInteger(cutNo) || cutNo < 1 || cutNo > SHOT_COUNT) {
      throw new BadRequestException('없는 컷입니다.');
    }
    const me = await this.cuts.member(code, token);
    if (await this.hasClip(me.id, cutNo)) return;
    if (!(await this.canSend(me.roomId))) this.tooLate();
    const body = await readBody();
    if (!clipFormat(body)) {
      throw new BadRequestException('MP4나 WebM 영상만 올릴 수 있습니다.');
    }
    const key = clipKey(code, me.slotNo, cutNo);
    await this.disk.put(key, body, { contentType: 'application/octet-stream' });
    const [saved] = await this.pool.execute<ResultSetHeader>(
      `INSERT IGNORE INTO clip (participant_id, cut_no)
       SELECT ?, ? FROM room r WHERE r.id = ? AND ${CAN_SEND}`,
      [me.id, cutNo, me.roomId],
    );
    if (saved.affectedRows === 1 || (await this.hasClip(me.id, cutNo))) return;
    // 올리는 사이 방이 만료됐거나 이미 만들기 시작했다.
    await this.disk.delete(key);
    this.tooLate();
  }

  /** 내 영상을 모두 올렸다. 새로고침해서 올릴 영상이 없을 때도 부른다. */
  async finishClips(code: string, token: string) {
    const me = await this.cuts.member(code, token);
    await this.pool.execute(
      `UPDATE participant p JOIN room r ON r.id = p.room_id
          SET p.clips_at = COALESCE(p.clips_at, NOW(3))
        WHERE p.id = ? AND ${CAN_SEND}`,
      [me.id],
    );
  }

  /** 영상을 만들어 달라고 한다. 여러 명이 눌러도 방마다 한 번만 만든다. */
  async request(code: string, token: string) {
    const me = await this.cuts.member(code, token);
    if (!['COMPOSING', 'COMPLETED'].includes(me.status)) {
      throw new ConflictException('아직 4컷을 정하지 않았습니다.');
    }
    await this.pool.execute(
      `UPDATE room SET video_requested_at = NOW(3)
        WHERE id = ? AND status = 'COMPOSING' AND video_requested_at IS NULL`,
      [me.roomId],
    );
  }

  /** 완성된 영상의 저장 위치. 이 방의 참가자에게만 알려 준다. */
  async video(code: string, token: string) {
    const me = await this.cuts.member(code, token);
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT video_id FROM room WHERE id = ?',
      [me.roomId],
    );
    const id = rows[0]?.video_id as string | null | undefined;
    if (!id) throw new NotFoundException('완성된 영상이 없습니다.');
    return videoKey(code, id);
  }

  /** 만들 영상이 있으면 하나 만든다. 이미 만드는 중이면 아무것도 하지 않는다. */
  @Interval(1_000)
  async work(): Promise<void> {
    if (this.working || this.closing.signal.aborted) return;
    this.working = this.next()
      .catch((error: unknown) =>
        this.logger.error('영상 작업을 확인하지 못했습니다.', error),
      )
      .finally(() => (this.working = undefined));
    await this.working;
  }

  private async next() {
    await this.giveUp();
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT r.id, r.code, r.frame_id, r.pick, r.video_attempts,
              TIMESTAMPDIFF(SECOND, r.video_requested_at, NOW(3)) AS waited
         FROM room r
        WHERE r.status = 'COMPOSING' AND r.video_requested_at IS NOT NULL
          AND (r.video_locked_until IS NULL OR r.video_locked_until <= NOW(3))
        ORDER BY r.video_requested_at`,
    );
    for (const row of rows) {
      const id = row.id as number;
      const attempts = row.video_attempts as number;
      if (attempts === 0 && (await this.mustWait(id, row.waited as number))) {
        continue;
      }
      // 서버가 여러 대여도 한 대만 가져간다.
      const [claimed] = await this.pool.execute<ResultSetHeader>(
        `UPDATE room SET video_attempts = video_attempts + 1,
                video_locked_until = NOW(3) + INTERVAL ${LOCK_SECONDS} SECOND
          WHERE id = ? AND status = 'COMPOSING' AND video_attempts = ?`,
        [id, attempts],
      );
      if (claimed.affectedRows === 0) continue;
      await this.make({
        id,
        code: row.code as string,
        frameId: row.frame_id as number,
        pick: row.pick as Pick,
        attempt: attempts + 1,
      });
      return;
    }
  }

  private async mustWait(roomId: number, waited: number) {
    const [pending] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id FROM participant
        WHERE room_id = ? AND left_at IS NULL AND clips_at IS NULL`,
      [roomId],
    );
    if (pending.length === 0) return false;
    const connected = pending.some((row) => this.calls.get(row.id as number));
    return (
      waited < (connected ? WAIT_CONNECTED_SECONDS : WAIT_DISCONNECTED_SECONDS)
    );
  }

  /** 여러 번 실패하면 영상 없이 끝낸다. 사진은 그대로 받을 수 있다. */
  private async giveUp() {
    const where = `status = 'COMPOSING' AND video_attempts >= ${MAX_ATTEMPTS}
      AND (video_locked_until IS NULL OR video_locked_until <= NOW(3))`;
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, code FROM room WHERE ${where}`,
    );
    for (const row of rows) {
      await this.change(
        row.code as string,
        `UPDATE room SET status = 'COMPLETED' WHERE id = ? AND ${where}`,
        [row.id as number],
      );
    }
  }

  private async make(job: Job) {
    const { id, code, attempt } = job;
    const started = Date.now();
    const dir = await mkdtemp(join(tmpdir(), 'fourcut-video-'));
    try {
      const signal = AbortSignal.any([
        this.closing.signal,
        AbortSignal.timeout(TIMEOUT_MS),
      ]);
      const { frameId, pick } = job;
      const cuts = await this.collect(job, dir);
      const strip = { cuts, frameId, filter: pick.filter };
      await composeVideo(strip, dir, 'result.mp4', signal);

      const key = videoKey(code, `${attempt}`);
      await this.disk.put(key, await readFile(join(dir, 'result.mp4')), {
        contentType: 'video/mp4',
      });
      // 늦게 끝난 옛 작업이나, 그사이 만료된 방의 결과는 버린다.
      const saved = await this.change(
        code,
        `UPDATE room SET status = 'COMPLETED', video_id = ?
          WHERE id = ? AND status = 'COMPOSING' AND video_attempts = ?`,
        [`${attempt}`, id, attempt],
      );
      if (!saved) await this.disk.delete(key);
      this.logger.log(
        `방 ${id}의 영상: ${Date.now() - started}ms${saved ? '' : ' (버림)'}`,
      );
    } catch (error) {
      if (this.closing.signal.aborted) return;
      this.logger.error(`방 ${id}의 영상을 만들지 못했습니다.`, error);
      await this.pool.execute(
        `UPDATE room SET video_locked_until = NULL
          WHERE id = ? AND video_attempts = ?`,
        [id, attempt],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** 고른 컷의 영상과 사진을 작업 폴더로 가져온다. 자리 순서는 사진과 같다. */
  private async collect({ id, code, pick }: Job, dir: string) {
    const [people] = await this.pool.execute<RowDataPacket[]>(
      'SELECT id, slot_no FROM participant WHERE room_id = ? ORDER BY slot_no',
      [id],
    );
    const cutsOf = async (table: 'photo' | 'clip') => {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT p.slot_no, f.cut_no FROM ${table} f
           JOIN participant p ON p.id = f.participant_id WHERE p.room_id = ?`,
        [id],
      );
      return new Set(rows.map((row) => `${row.slot_no}-${row.cut_no}`));
    };
    const photos = await cutsOf('photo');
    const clips = await cutsOf('clip');

    const cuts: Source[][] = [];
    for (const cutNo of pick.cutNos) {
      const cut: Source[] = [];
      for (const { slot_no: slotNo } of people as { slot_no: number }[]) {
        const name = `${slotNo}-${cutNo}`;
        const source: Source = {};
        if (photos.has(name)) {
          source.photo = `${name}.jpg`;
          await this.fetch(photoKey(code, slotNo, cutNo), dir, source.photo);
        }
        if (clips.has(name)) {
          const file = `${name}.clip`;
          await this.fetch(clipKey(code, slotNo, cutNo), dir, file);
          const format = clipFormat(await readFile(join(dir, file)));
          if (format) source.clip = { file, format };
        }
        cut.push(source);
      }
      cuts.push(cut);
    }
    return cuts;
  }

  private async fetch(key: string, dir: string, name: string) {
    const { body } = await this.disk.get(key);
    await pipeline(body, createWriteStream(join(dir, name)));
  }

  private async canSend(roomId: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT 1 FROM room r WHERE r.id = ? AND ${CAN_SEND}`,
      [roomId],
    );
    return rows.length > 0;
  }

  private async hasClip(participantId: number, cutNo: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT 1 FROM clip WHERE participant_id = ? AND cut_no = ?',
      [participantId, cutNo],
    );
    return rows.length > 0;
  }

  private tooLate(): never {
    throw new ConflictException('지금은 영상을 올릴 수 없습니다.');
  }

  private async change(code: string, sql: string, values: (string | number)[]) {
    const [result] = await this.pool.execute<ResultSetHeader>(sql, values);
    if (result.affectedRows === 1) this.events.emit(ROOM_CHANGED, code);
    return result.affectedRows === 1;
  }
}
