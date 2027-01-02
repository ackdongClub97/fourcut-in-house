import {
  ConflictException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { createHash, randomBytes } from 'node:crypto';
import type {
  Pool,
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from 'mysql2/promise';
import { DB_POOL } from '../database/database.module.js';
import { CallPresence } from './call-presence.js';
import type { Pick } from './pick.js';
import { RoomExpiryService } from './room-expiry.service.js';
import { PARTICIPANT_REMOVED, ROOM_CHANGED } from './room.events.js';
import {
  SHOT_INTERVAL_SECONDS,
  ShootingService,
  shotTimes,
} from './shooting.service.js';

const MAX_PARTICIPANTS = 3;
/** 입장을 마감하기 전에 친구의 연결이 이만큼 끊겨 있으면 떠난 것으로 본다. */
const GUEST_MISSING_MS = 60_000;
/** 이 상태가 지나면 촬영이 끝난 것이므로 초대 링크도 만료된다. */
const BEFORE_SHOOTING_ENDS = ['WAITING', 'SELECTING', 'SHOOTING', 'PAUSED'];

interface RoomRow extends RowDataPacket {
  id: number;
  code: string;
  status: string;
  frame_id: number | null;
  joined_count: number;
  first_shot_at: Date | null;
  pick: Pick | null;
  pick_until: Date | null;
  video_id: string | null;
  expires_at: Date;
  expired_reason: string | null;
}

interface ParticipantRow extends RowDataPacket {
  id: number;
  slot_no: number;
  is_host: number;
}

const newToken = () => randomBytes(32).toString('base64url');
const hash = (token: string) =>
  createHash('sha256').update(token).digest('hex');

@Injectable()
export class RoomService {
  /** 끊긴 친구와, 끊긴 것을 처음 안 시각. 서버를 다시 켜면 처음부터 다시 기다린다. */
  private missing = new Map<number, number>();

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(RoomExpiryService) private readonly expiry: RoomExpiryService,
    @Inject(EventEmitter2) private readonly events: EventEmitter2,
    @Inject(CallPresence) private readonly calls: CallPresence,
    @Inject(ShootingService) private readonly shooting: ShootingService,
  ) {}

  async create() {
    const code = randomBytes(9).toString('base64url');
    const token = newToken();
    await this.transaction(async (conn) => {
      const [room] = await conn.execute<ResultSetHeader>(
        `INSERT INTO room (code, joined_count, created_at, expires_at)
         VALUES (?, 1, NOW(3), NOW(3) + INTERVAL 10 MINUTE)`,
        [code],
      );
      await this.addParticipant(conn, room.insertId, token, 1, true);
    });
    return { ...(await this.get(code)), token, slotNo: 1 };
  }

  async get(code: string) {
    const room = await this.findRoom(code);
    return {
      code: room.code,
      status: room.status,
      frameId: room.frame_id,
      joinedCount: room.joined_count,
      shotTimes: shotTimes(room.first_shot_at),
      pick: room.pick,
      pickUntil: room.pick_until?.toISOString() ?? null,
      /** COMPLETED인데 false면 영상을 만들지 못한 것이다. */
      videoReady: room.video_id !== null,
      expiresAt: room.expires_at.toISOString(),
      expiredReason: room.expired_reason,
    };
  }

  /** 바뀐 상태를 참가자 모두에게 알리고, 요청한 사람에게도 돌려준다. */
  private changed(code: string) {
    this.events.emit(ROOM_CHANGED, code);
    return this.get(code);
  }

  /** 이 방의 참가자인지 확인한다. 아니면 예외를 던진다. */
  async findParticipant(code: string, token: string) {
    const room = await this.findRoom(code);
    const me = await this.authenticate(room.id, token);
    return {
      id: me.id,
      slotNo: me.slot_no,
      isHost: me.is_host === 1,
      roomId: room.id,
      status: room.status,
    };
  }

  async join(code: string) {
    const token = newToken();
    const slotNo = await this.transaction(async (conn) => {
      // 확인과 변경이 한 문장이라, 동시에 요청이 와도 3명을 넘지 않는다.
      const [updated] = await conn.execute<ResultSetHeader>(
        `UPDATE room SET joined_count = joined_count + 1
          WHERE code = ? AND status = 'WAITING' AND expires_at > NOW(3)
            AND joined_count < ?`,
        [code, MAX_PARTICIPANTS],
      );
      if (updated.affectedRows === 0) return null;

      // 위 UPDATE가 방을 잠갔으므로 빈자리를 고르는 동안 아무도 끼어들지 못한다.
      const [rows] = await conn.execute<RowDataPacket[]>(
        `SELECT r.id AS room_id, p.slot_no
           FROM room r JOIN participant p ON p.room_id = r.id
          WHERE r.code = ?`,
        [code],
      );
      const used = new Set(rows.map((row) => row.slot_no as number));
      let slot = 1;
      while (used.has(slot)) slot++;
      await this.addParticipant(
        conn,
        rows[0].room_id as number,
        token,
        slot,
        false,
      );
      return slot;
    });

    if (slotNo === null) {
      const room = await this.findActiveRoom(code);
      if (!BEFORE_SHOOTING_ENDS.includes(room.status)) {
        throw new GoneException('만료된 링크입니다.');
      }
      throw new ConflictException(
        room.status === 'WAITING'
          ? '방이 가득 찼습니다.'
          : '입장이 마감된 방입니다.',
      );
    }
    return { ...(await this.changed(code)), token, slotNo };
  }

  /** 입장을 마감하고 프레임 선택 단계로 넘어간다. 방장 혼자여도 된다. 이때부터 아무도 새로 들어올 수 없다. */
  async select(code: string, token: string | undefined) {
    const room = await this.findActiveRoom(code);
    const me = await this.authenticate(room.id, token);
    if (!me.is_host)
      throw new ForbiddenException('방장만 입장을 마감할 수 있습니다.');

    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE room SET status = 'SELECTING'
        WHERE id = ? AND status = 'WAITING' AND expires_at > NOW(3)`,
      [room.id],
    );
    if (result.affectedRows === 0) {
      const now = await this.findActiveRoom(code);
      // 버튼을 두 번 눌러도 이미 마감됐으면 성공으로 본다.
      if (now.status !== 'SELECTING') {
        throw new ConflictException('이미 촬영이 시작된 방입니다.');
      }
    }
    return this.changed(code);
  }

  /** 방장이 고르는 중인 프레임을 저장해 참가자 화면에도 보이게 한다. 확정은 start가 한다. */
  async chooseFrame(code: string, token: string | undefined, frameId: number) {
    const room = await this.findActiveRoom(code);
    const me = await this.authenticate(room.id, token);
    if (!me.is_host)
      throw new ForbiddenException('방장만 프레임을 고를 수 있습니다.');

    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE room SET frame_id = ?
        WHERE id = ? AND status = 'SELECTING' AND expires_at > NOW(3)`,
      [frameId, room.id],
    );
    if (result.affectedRows === 0) {
      throw new ConflictException('프레임을 고르는 단계가 아닙니다.');
    }
    return this.changed(code);
  }

  /** 프레임을 확정하고 촬영을 시작한다. */
  async start(code: string, token: string | undefined, frameId: number) {
    const room = await this.findActiveRoom(code);
    const me = await this.authenticate(room.id, token);
    if (!me.is_host) throw new ForbiddenException('방장만 시작할 수 있습니다.');

    if (this.calls.hasUnready(code)) {
      throw new ConflictException('카메라를 켜지 않은 친구가 있습니다.');
    }
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE room
          SET status = 'SHOOTING', frame_id = ?,
              first_shot_at = NOW(3) + INTERVAL ${SHOT_INTERVAL_SECONDS} SECOND,
              expires_at = NOW(3) + INTERVAL 24 HOUR
        WHERE id = ? AND status = 'SELECTING' AND expires_at > NOW(3)`,
      [frameId, room.id],
    );
    if (result.affectedRows === 0) {
      const now = await this.findActiveRoom(code);
      throw new ConflictException(
        now.status === 'WAITING'
          ? '먼저 입장을 마감해야 합니다.'
          : '이미 촬영이 시작된 방입니다.',
      );
    }
    return this.changed(code);
  }

  /** 나가기 버튼을 눌렀을 때. 인터넷이 끊긴 경우에는 부르지 않는다. */
  async leave(code: string, token: string | undefined) {
    const room = await this.findActiveRoom(code);
    const me = await this.authenticate(room.id, token);
    if (me.is_host) {
      await this.expiry.expireByHostLeaving(room.id);
    } else if (['WAITING', 'SELECTING'].includes(room.status)) {
      await this.releaseSlot(room.id, me.id);
    } else {
      await this.leaveAfterStart(me.id);
    }
    return this.changed(code);
  }

  /**
   * 나가기를 누르지 않고 떠난 친구의 자리를 비운다. 그대로 두면 인원이 실제보다 많아져
   * 다른 친구가 들어오지 못하고, 네컷에도 빈칸이 생긴다.
   * 마감한 뒤에는 다시 들어올 수 없으므로 잠깐 끊긴 사람을 내보내지 않는다.
   */
  @Interval(5_000)
  async removeMissingGuests(now = Date.now()): Promise<void> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT r.id AS room_id, r.code, p.id
         FROM room r JOIN participant p ON p.room_id = r.id
        WHERE r.status = 'WAITING' AND p.is_host = 0`,
    );
    const before = this.missing;
    this.missing = new Map();
    for (const row of rows) {
      const id = row.id as number;
      if (this.calls.get(id)) continue;
      const since = before.get(id) ?? now;
      if (now - since < GUEST_MISSING_MS) {
        this.missing.set(id, since);
        continue;
      }
      await this.releaseSlot(row.room_id as number, id, ['WAITING']);
      this.events.emit(ROOM_CHANGED, row.code as string);
    }
  }

  /** 촬영을 시작한 뒤에 친구가 나가면 사진과 자리는 남겨 두고, 더는 기다리지 않는다. */
  private async leaveAfterStart(participantId: number) {
    await this.pool.execute(
      'UPDATE participant SET left_at = NOW(3) WHERE id = ?',
      [participantId],
    );
    this.events.emit(PARTICIPANT_REMOVED, participantId);
  }

  /** 촬영 전에 손님이 나가면 자리를 비운다. 입장 마감 전이면 다른 친구가 들어올 수 있다. */
  private async releaseSlot(
    roomId: number,
    participantId: number,
    statuses = ['WAITING', 'SELECTING'],
  ) {
    const removed = await this.transaction(async (conn) => {
      // 입장과 같은 순서(방 → 참가자)로 잠가야 교착 상태를 피한다.
      const [rooms] = await conn.execute<RowDataPacket[]>(
        'SELECT status FROM room WHERE id = ? FOR UPDATE',
        [roomId],
      );
      if (!statuses.includes(rooms[0]?.status as string)) return false;
      const [deleted] = await conn.execute<ResultSetHeader>(
        'DELETE FROM participant WHERE id = ?',
        [participantId],
      );
      // 나가기를 두 번 눌러도 인원은 한 번만 줄어든다.
      await conn.execute(
        'UPDATE room SET joined_count = joined_count - ? WHERE id = ?',
        [deleted.affectedRows, roomId],
      );
      return deleted.affectedRows === 1;
    });
    if (removed) this.events.emit(PARTICIPANT_REMOVED, participantId);
  }

  private async findRoom(code: string): Promise<RoomRow> {
    await this.expiry.expireDue(code);
    await this.shooting.finishDue(code);
    const [rows] = await this.pool.execute<RoomRow[]>(
      'SELECT * FROM room WHERE code = ?',
      [code],
    );
    if (rows.length === 0) throw new NotFoundException('없는 방입니다.');
    return rows[0];
  }

  private async findActiveRoom(code: string): Promise<RoomRow> {
    const room = await this.findRoom(code);
    if (room.status === 'EXPIRED') throw new GoneException('만료된 방입니다.');
    return room;
  }

  private async authenticate(roomId: number, token: string | undefined) {
    const [rows] = await this.pool.execute<ParticipantRow[]>(
      'SELECT * FROM participant WHERE room_id = ? AND token_hash = ?',
      [roomId, hash(token ?? '')],
    );
    if (rows.length === 0)
      throw new UnauthorizedException('이 방의 참가자가 아닙니다.');
    return rows[0];
  }

  private async addParticipant(
    conn: PoolConnection,
    roomId: number,
    token: string,
    slotNo: number,
    isHost: boolean,
  ) {
    await conn.execute(
      `INSERT INTO participant (room_id, token_hash, slot_no, is_host)
       VALUES (?, ?, ?, ?)`,
      [roomId, hash(token), slotNo, isHost],
    );
  }

  private async transaction<T>(
    work: (conn: PoolConnection) => Promise<T>,
  ): Promise<T> {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await work(conn);
      await conn.commit();
      return result;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }
}
