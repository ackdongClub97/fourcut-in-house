import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { StorageDisk } from '@nestjs/storage';
import { randomBytes } from 'node:crypto';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { DB_POOL } from '../database/database.module.js';
import { CallPresence } from './call-presence.js';
import { completePick, parsePick, PICK_COUNT, PICK_SECONDS } from './pick.js';
import type { Pick } from './pick.js';
import { ROOM_CHANGED } from './room.events.js';
import { RoomService } from './room.service.js';
import { FINISH_AFTER_SECONDS, SHOT_COUNT } from './shooting.service.js';

/** 촬영이 끝난 뒤 사진을 기다리는 시간 */
const WAIT_CONNECTED_SECONDS = 10 * 60;
const WAIT_DISCONNECTED_SECONDS = 60;
/** 4컷을 확정한 뒤의 상태 */
const CONFIRMED = ['COMPOSING', 'COMPLETED'];

export const roomFolder = (code: string) => `rooms/${code}/`;
export const photoKey = (code: string, slotNo: number, cutNo: number) =>
  `${roomFolder(code)}${slotNo}-${cutNo}.jpg`;
const backgroundKey = (code: string, id: string) =>
  `${roomFolder(code)}background-${id}.jpg`;

/** 확장자나 브라우저가 알려 준 형식이 아니라 내용으로 JPEG인지 확인한다. */
function assertJpeg(body: Buffer) {
  if (body.subarray(0, 3).toString('hex') !== 'ffd8ff') {
    throw new BadRequestException('JPEG 사진만 올릴 수 있습니다.');
  }
}

/** 참가자들의 사진을 모으고, 방장이 4컷을 고르게 한다. */
@Injectable()
export class CutsService {
  private readonly logger = new Logger(CutsService.name);

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(EventEmitter2) private readonly events: EventEmitter2,
    @Inject(CallPresence) private readonly calls: CallPresence,
    @Inject(RoomService) private readonly rooms: RoomService,
    @Inject(StorageDisk) private readonly disk: StorageDisk,
  ) {}

  /** 찍은 사진 한 장을 받는다. 같은 컷을 다시 보내도 처음 것만 남는다. */
  async savePhoto(
    code: string,
    token: string,
    cutNo: number,
    readBody: () => Promise<Buffer>,
  ) {
    if (!Number.isInteger(cutNo) || cutNo < 1 || cutNo > SHOT_COUNT) {
      throw new BadRequestException('없는 컷입니다.');
    }
    const me = await this.member(code, token);
    if (await this.hasPhoto(me.id, cutNo)) return;
    if (!['SHOOTING', 'UPLOADING'].includes(me.status)) {
      throw new ConflictException('지금은 사진을 올릴 수 없습니다.');
    }
    const body = await readBody();
    assertJpeg(body);
    const key = photoKey(code, me.slotNo, cutNo);
    await this.disk.put(key, body, { contentType: 'image/jpeg' });
    const [saved] = await this.pool.execute<ResultSetHeader>(
      `INSERT IGNORE INTO photo (participant_id, cut_no)
       SELECT ?, ? FROM room WHERE id = ? AND status IN ('SHOOTING', 'UPLOADING')`,
      [me.id, cutNo, me.roomId],
    );
    if (saved.affectedRows === 1 || (await this.hasPhoto(me.id, cutNo))) return;
    // 올리는 사이 방이 만료됐다. 지우지 않으면 파일만 남는다.
    await this.disk.delete(key);
    throw new ConflictException('지금은 사진을 올릴 수 없습니다.');
  }

  /** 내 사진을 모두 올렸다. 마지막 사람이면 바로 고르기로 넘어간다. */
  async finishUploading(code: string, token: string) {
    const me = await this.member(code, token);
    await this.pool.execute(
      `UPDATE participant p JOIN room r ON r.id = p.room_id
          SET p.uploaded_at = NOW(3)
        WHERE p.id = ? AND r.status = 'UPLOADING'`,
      [me.id],
    );
    await this.startPicking(code, false);
  }

  /** 끊기거나 늦는 사람을 정해진 시간까지만 기다린다. */
  @Interval(1_000)
  async checkUploads(): Promise<void> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT r.code, p.id,
              TIMESTAMPDIFF(SECOND, r.first_shot_at, NOW(3)) - ${FINISH_AFTER_SECONDS} AS waited
         FROM room r LEFT JOIN participant p
           ON p.room_id = r.id AND p.left_at IS NULL AND p.uploaded_at IS NULL
        WHERE r.status = 'UPLOADING'`,
    );
    for (const code of new Set(rows.map((row) => row.code as string))) {
      const pending = rows.filter((row) => row.code === code);
      const connected = pending.some((row) => this.calls.get(row.id as number));
      const limit = connected
        ? WAIT_CONNECTED_SECONDS
        : WAIT_DISCONNECTED_SECONDS;
      await this.startPicking(code, (pending[0].waited as number) >= limit);
    }
  }

  /** 모두 올렸거나 기다릴 만큼 기다렸으면 넘어간다. 사진이 하나도 없으면 실패다. */
  private async startPicking(code: string, force: boolean) {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE room r
          SET status = IF(EXISTS (
                SELECT 1 FROM photo f JOIN participant p ON p.id = f.participant_id
                 WHERE p.room_id = r.id), 'PICKING', 'FAILED'),
              pick_until = NOW(3) + INTERVAL ${PICK_SECONDS} SECOND
        WHERE r.code = ? AND r.status = 'UPLOADING' AND (? OR NOT EXISTS (
                SELECT 1 FROM participant p WHERE p.room_id = r.id
                   AND p.left_at IS NULL AND p.uploaded_at IS NULL))`,
      [code, force],
    );
    if (result.affectedRows === 1) this.events.emit(ROOM_CHANGED, code);
  }

  /** 누가 어느 컷을 찍었는지. 자리 순서가 네컷에서 왼쪽부터의 순서다. */
  async list(code: string, token: string) {
    const me = await this.member(code, token);
    const [people] = await this.pool.execute<RowDataPacket[]>(
      'SELECT slot_no FROM participant WHERE room_id = ? ORDER BY slot_no',
      [me.roomId],
    );
    return {
      slots: people.map((row) => row.slot_no as number),
      photos: await this.photos(me.roomId),
    };
  }

  private async photos(roomId: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT p.slot_no, f.cut_no FROM photo f
         JOIN participant p ON p.id = f.participant_id
        WHERE p.room_id = ? ORDER BY f.cut_no, p.slot_no`,
      [roomId],
    );
    return rows.map((row) => ({
      slotNo: row.slot_no as number,
      cutNo: row.cut_no as number,
    }));
  }

  /** 사진의 저장 위치. 이 방의 참가자에게만 알려 준다. */
  async photo(code: string, token: string, slotNo: number, cutNo: number) {
    await this.member(code, token);
    return photoKey(code, slotNo, cutNo);
  }

  /** 방장이 고르는 중인 내용을 저장해 참가자 화면에도 보이게 한다. */
  async preview(code: string, token: string, body: unknown) {
    const me = await this.host(code, token);
    const pick = parsePick(body, await this.backgroundId(me.roomId));
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE room SET pick = ?
        WHERE id = ? AND status = 'PICKING' AND pick_until > NOW(3)`,
      [JSON.stringify(pick), me.roomId],
    );
    if (result.affectedRows === 0) {
      throw new ConflictException('사진을 고르는 단계가 아닙니다.');
    }
    this.events.emit(ROOM_CHANGED, code);
  }

  /** 4컷과 꾸미기를 확정한다. 두 번 눌러도 처음 정한 것만 남고, 되돌릴 수 없다. */
  async confirm(code: string, token: string, body: unknown) {
    const me = await this.host(code, token);
    if (CONFIRMED.includes(me.status)) return this.rooms.get(code);
    const pick = parsePick(body, await this.backgroundId(me.roomId));
    const photos = await this.photos(me.roomId);
    const available = new Set(photos.map((photo) => photo.cutNo));
    if (
      pick.cutNos.length !== Math.min(PICK_COUNT, available.size) ||
      !pick.cutNos.every((no) => available.has(no))
    ) {
      throw new BadRequestException('찍힌 컷 중에서 4컷을 골라야 합니다.');
    }
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE room SET pick = ?, status = 'COMPOSING'
        WHERE id = ? AND status = 'PICKING'`,
      [JSON.stringify(pick), me.roomId],
    );
    if (result.affectedRows === 1) this.events.emit(ROOM_CHANGED, code);
    const room = await this.rooms.get(code);
    if (!CONFIRMED.includes(room.status)) {
      throw new ConflictException('사진을 고르는 단계가 아닙니다.');
    }
    return room;
  }

  /** 시간이 끝난 방은 모자란 컷을 채워 확정한다. 방장이 끊겨 있어도 끝난다. */
  @Interval(1_000)
  async confirmOverdue(): Promise<void> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, code, pick, background_id FROM room
        WHERE status = 'PICKING' AND pick_until <= NOW(3)`,
    );
    for (const row of rows) {
      const roomId = row.id as number;
      const pick = completePick(
        row.pick as Pick | null,
        await this.photos(roomId),
        row.background_id as string | null,
      );
      // 그사이 방장이 확정했으면 방장이 정한 것을 남긴다.
      const [result] = await this.pool.execute<ResultSetHeader>(
        `UPDATE room SET pick = ?, status = 'COMPOSING'
          WHERE id = ? AND status = 'PICKING'`,
        [JSON.stringify(pick), roomId],
      );
      if (result.affectedRows === 1) {
        this.events.emit(ROOM_CHANGED, row.code as string);
      }
    }
  }

  /** 방장이 고른 배경 사진을 저장한다. 참가자도 같은 배경을 볼 수 있다. */
  async saveBackground(
    code: string,
    token: string,
    readBody: () => Promise<Buffer>,
  ) {
    const me = await this.host(code, token);
    if (me.status !== 'PICKING') {
      throw new ConflictException('사진을 고르는 단계가 아닙니다.');
    }
    const body = await readBody();
    assertJpeg(body);
    const previous = await this.backgroundId(me.roomId);
    const id = randomBytes(6).toString('hex');
    await this.disk.put(backgroundKey(code, id), body, {
      contentType: 'image/jpeg',
    });
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE room SET background_id = ?
        WHERE id = ? AND status = 'PICKING' AND pick_until > NOW(3)`,
      [id, me.roomId],
    );
    if (result.affectedRows === 0) {
      await this.disk.delete(backgroundKey(code, id));
      throw new ConflictException('사진을 고르는 단계가 아닙니다.');
    }
    if (previous) await this.disk.delete(backgroundKey(code, previous));
    return { id };
  }

  async background(code: string, token: string, id: string) {
    const me = await this.member(code, token);
    if (id !== (await this.backgroundId(me.roomId))) {
      throw new NotFoundException('없는 배경입니다.');
    }
    return backgroundKey(code, id);
  }

  /** 만료된 방의 사진을 지운다. 지우지 못하면 다음번에 다시 시도한다. */
  @Interval(5_000)
  async deleteExpiredFiles(): Promise<void> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, code FROM room
        WHERE status = 'EXPIRED' AND first_shot_at IS NOT NULL
          AND files_deleted_at IS NULL`,
    );
    for (const row of rows) {
      const code = row.code as string;
      try {
        const keys: string[] = [];
        for await (const file of this.disk.listAll({
          prefix: roomFolder(code),
        })) {
          keys.push(file.key);
        }
        await this.disk.delete(keys);
        await this.pool.execute(
          'UPDATE room SET files_deleted_at = NOW(3) WHERE id = ?',
          [row.id as number],
        );
      } catch (error) {
        this.logger.error(`방 ${code}의 사진을 지우지 못했습니다.`, error);
      }
    }
  }

  /** 만료되지 않은 방의 참가자인지 확인한다. */
  async member(code: string, token: string) {
    const me = await this.rooms.findParticipant(code, token);
    if (me.status === 'EXPIRED') throw new GoneException('만료된 방입니다.');
    return me;
  }

  private async host(code: string, token: string) {
    const me = await this.member(code, token);
    if (!me.isHost) throw new ForbiddenException('방장만 고를 수 있습니다.');
    return me;
  }

  private async hasPhoto(participantId: number, cutNo: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT 1 FROM photo WHERE participant_id = ? AND cut_no = ?',
      [participantId, cutNo],
    );
    return rows.length > 0;
  }

  private async backgroundId(roomId: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT background_id FROM room WHERE id = ?',
      [roomId],
    );
    return (rows[0]?.background_id ?? null) as string | null;
  }
}
