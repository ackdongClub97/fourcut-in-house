import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { DB_POOL } from '../database/database.module.js';
import { ROOM_CHANGED } from './room.events.js';

/**
 * 방 만료 규칙
 *  1. 촬영을 시작한 뒤 방장이 나가면 바로 만료 (HOST_LEFT)
 *     촬영 중에 방장의 연결이 30초 끊겨도 같다 (ShootingService)
 *  2. 촬영을 시작하지 않고 10분이 지나면 만료 (NOT_STARTED)
 *  3. 그 밖의 방은 24시간 뒤 만료 (RETENTION)
 * 2번과 3번은 room.expires_at 시각으로 판단한다.
 */
@Injectable()
export class RoomExpiryService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(EventEmitter2) private readonly events: EventEmitter2,
  ) {}

  /** 아무도 접속하지 않는 방도 정리되도록 5초마다 확인한다. */
  @Interval(5_000)
  async expireAllDue(): Promise<void> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT code FROM room
        WHERE expires_at <= NOW(3) AND status <> 'EXPIRED'`,
    );
    for (const row of rows) await this.expireDue(row.code as string);
  }

  /** 시간이 지났으면 방을 만료시키고 참가자에게 알린다. */
  async expireDue(code: string): Promise<void> {
    // MySQL은 SET을 왼쪽부터 적용하므로, status를 바꾸기 전에 이유를 정해야 한다.
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE room
          SET expired_reason = IF(status IN ('WAITING', 'SELECTING'), 'NOT_STARTED', 'RETENTION'),
              status = 'EXPIRED'
        WHERE code = ? AND expires_at <= NOW(3) AND status <> 'EXPIRED'`,
      [code],
    );
    if (result.affectedRows === 1) this.events.emit(ROOM_CHANGED, code);
  }

  /** 촬영을 시작한 방이면 만료시킨다. 촬영 전이면 아무것도 바꾸지 않는다. */
  async expireByHostLeaving(roomId: number): Promise<boolean> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE room
          SET status = 'EXPIRED', expired_reason = 'HOST_LEFT', expires_at = NOW(3)
        WHERE id = ? AND status IN ('SHOOTING', 'UPLOADING', 'PICKING', 'COMPOSING', 'COMPLETED')`,
      [roomId],
    );
    return result.affectedRows === 1;
  }
}
