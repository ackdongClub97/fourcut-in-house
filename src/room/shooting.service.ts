import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { DB_POOL } from '../database/database.module.js';
import { CallPresence } from './call-presence.js';
import { ROOM_CHANGED } from './room.events.js';

export const SHOT_COUNT = 8;
export const SHOT_INTERVAL_SECONDS = 20;
/** 마지막 컷을 저장하고 잠깐 보여 줄 시간을 준 뒤 촬영을 끝낸다. */
export const FINISH_AFTER_SECONDS =
  (SHOT_COUNT - 1) * SHOT_INTERVAL_SECONDS + 2;
/** 방은 만든 사람이 첫 자리에 앉는다. */
const HOST_SLOT = 1;
/** 방장이 끊기면 이 시간 동안 돌아오기를 기다린다. */
const HOST_MISSING_SECONDS = 30;
/** 정해진 시각과 이보다 차이 나는 보고는 받지 않는다. */
const MAX_DRIFT_MS = 2_000;

/** 8번의 촬영 시각. 첫 컷만 저장하고 나머지는 20초씩 더한다. */
export const shotTimes = (firstShotAt: Date | null) =>
  firstShotAt &&
  Array.from({ length: SHOT_COUNT }, (_, i) =>
    new Date(
      firstShotAt.getTime() + i * SHOT_INTERVAL_SECONDS * 1000,
    ).toISOString(),
  );

/**
 * 촬영을 끝내거나, 방장이 없으면 중단한다.
 * 대기 시간을 DB의 시각으로 판단하므로 서버를 다시 켜도 방이 멈추지 않는다.
 */
@Injectable()
export class ShootingService {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(EventEmitter2) private readonly events: EventEmitter2,
    @Inject(CallPresence) private readonly calls: CallPresence,
  ) {}

  @Interval(1_000)
  async checkAll(): Promise<void> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT code FROM room WHERE status = 'SHOOTING'`,
    );
    for (const row of rows) {
      const code = row.code as string;
      await this.finishDue(code);
      await this.checkHost(code);
    }
  }

  /** 8번째 시각이 지났으면 끝낸다. 모두의 보고를 기다리지 않는다. */
  async finishDue(code: string) {
    await this.change(
      code,
      `UPDATE room SET status = 'UPLOADING'
        WHERE code = ? AND status = 'SHOOTING'
          AND first_shot_at + INTERVAL ${FINISH_AFTER_SECONDS} SECOND <= NOW(3)`,
    );
  }

  /** 방장이 창을 닫았는지 잠깐 끊긴 것인지 알 수 없어, 30초 안에 돌아오지 않으면 나간 것으로 본다. */
  private async checkHost(code: string) {
    if (this.calls.inRoom(code).some((c) => c.slotNo === HOST_SLOT)) {
      await this.pool.execute(
        `UPDATE room SET host_missing_since = NULL
          WHERE code = ? AND host_missing_since IS NOT NULL`,
        [code],
      );
      return;
    }
    await this.pool.execute(
      `UPDATE room SET host_missing_since = NOW(3)
        WHERE code = ? AND status = 'SHOOTING' AND host_missing_since IS NULL`,
      [code],
    );
    await this.change(
      code,
      `UPDATE room
          SET status = 'EXPIRED', expired_reason = 'HOST_LEFT', expires_at = NOW(3)
        WHERE code = ? AND status = 'SHOOTING'
          AND host_missing_since + INTERVAL ${HOST_MISSING_SECONDS} SECOND <= NOW(3)`,
    );
  }

  /** 기기들이 시계를 맞추는 기준. 촬영 시각과 같은 DB의 시계를 쓴다. */
  async now(): Promise<number> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT NOW(3) AS now',
    );
    return (rows[0].now as Date).getTime();
  }

  /** 기기가 실제로 찍은 시각을 남긴다. 같은 컷을 두 번 알려도 처음 것만 남는다. */
  async record(participantId: number, cutNo: unknown, capturedAt: unknown) {
    if (!Number.isInteger(cutNo) || !Number.isFinite(capturedAt)) return;
    const cut = cutNo as number;
    if (cut < 1 || cut > SHOT_COUNT) return;
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT r.first_shot_at FROM room r JOIN participant p ON p.room_id = r.id
        WHERE p.id = ?`,
      [participantId],
    );
    const first = rows[0]?.first_shot_at as Date | null | undefined;
    if (!first) return;
    const due = first.getTime() + (cut - 1) * SHOT_INTERVAL_SECONDS * 1000;
    if (Math.abs((capturedAt as number) - due) > MAX_DRIFT_MS) return;
    await this.pool.execute(
      'INSERT IGNORE INTO shot (participant_id, cut_no, captured_at) VALUES (?, ?, ?)',
      [participantId, cut, new Date(capturedAt as number)],
    );
  }

  private async change(code: string, sql: string) {
    const [result] = await this.pool.execute<ResultSetHeader>(sql, [code]);
    if (result.affectedRows === 1) this.events.emit(ROOM_CHANGED, code);
  }
}
