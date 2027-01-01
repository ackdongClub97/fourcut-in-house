import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { App } from 'supertest/types.js';

process.env.DB_NAME = 'fourcut_test'; // 개발용 DB는 건드리지 않는다
const { AppModule } = await import('../src/app.module.js');
const { DB_POOL } = await import('../src/database/database.module.js');
const { RoomExpiryService } =
  await import('../src/room/room-expiry.service.js');

const { RoomGateway } = await import('../src/room/room.gateway.js');
const { RoomService } = await import('../src/room/room.service.js');

describe('방', () => {
  let app: INestApplication<App>;
  let pool: Pool;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    await app.listen(0);
    pool = app.get(DB_POOL);
  });
  beforeEach(() => pool.query('DELETE FROM room'));
  afterAll(() => app.close());

  const post = (path: string, token = '', body = {}) =>
    request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send(body);
  const get = (code: string) =>
    request(app.getHttpServer()).get(`/rooms/${code}`);
  const create = async () =>
    (await post('/rooms').expect(201)).body as { code: string; token: string };
  const join = async (code: string) =>
    (await post(`/rooms/${code}/join`).expect(201)).body as {
      token: string;
      slotNo: number;
    };
  const setStatus = (code: string, status: string) =>
    pool.execute('UPDATE room SET status = ? WHERE code = ?', [status, code]);
  /** 기다리는 대신 방의 시각을 과거로 옮긴다. */
  const passMinutes = (code: string, minutes: number) =>
    pool.execute(
      `UPDATE room SET created_at = created_at - INTERVAL ? MINUTE,
                       expires_at = expires_at - INTERVAL ? MINUTE
        WHERE code = ?`,
      [minutes, minutes, code],
    );
  const participants = async (code: string) => {
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT p.* FROM participant p JOIN room r ON r.id = p.room_id
        WHERE r.code = ?`,
      [code],
    );
    return rows.length;
  };

  describe('입장', () => {
    it('10명이 동시에 입장해도 방장을 포함해 3명만 들어온다', async () => {
      const { code } = await create();
      const results = await Promise.all(
        Array.from({ length: 10 }, () => post(`/rooms/${code}/join`)),
      );
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 201)).toHaveLength(2);
      expect(statuses.filter((s) => s === 409)).toHaveLength(8);
      expect(await participants(code)).toBe(3);
    });

    it('입장과 입장 마감이 겹쳐도 인원과 상태가 맞는다', async () => {
      for (let i = 0; i < 20; i++) {
        const { code, token } = await create();
        await join(code);
        const [joined, closed] = await Promise.all([
          post(`/rooms/${code}/join`),
          post(`/rooms/${code}/select`, token),
        ]);
        expect(closed.status).toBe(200);
        expect([201, 409]).toContain(joined.status);
        const room = (await get(code)).body as { joinedCount: number };
        expect(room.joinedCount).toBe(joined.status === 201 ? 3 : 2);
        expect(await participants(code)).toBe(room.joinedCount);
        await post(`/rooms/${code}/join`).expect(409);
      }
    });

    it('촬영 전에 손님이 나가면 그 자리에 다시 들어올 수 있다', async () => {
      const { code } = await create();
      const guest = await join(code);
      await join(code);
      await Promise.all([
        post(`/rooms/${code}/leave`, guest.token),
        post(`/rooms/${code}/leave`, guest.token),
      ]);
      expect((await get(code)).body).toMatchObject({ joinedCount: 2 });
      expect((await join(code)).slotNo).toBe(guest.slotNo);
      await post(`/rooms/${code}/join`).expect(409);
    });
  });

  describe('프레임 선택', () => {
    it('방장만, 2명 이상일 때만 입장을 마감할 수 있다', async () => {
      const { code, token } = await create();
      const select = `/rooms/${code}/select`;
      await post(select, token).expect(409);
      const guest = await join(code);
      await post(select, guest.token).expect(403);
      await post(select, 'wrong').expect(401);
      const closed = await post(select, token).expect(200);
      expect(closed.body).toMatchObject({ status: 'SELECTING' });
      await post(select, token).expect(200);
    });

    it('방장이 고르는 프레임을 참가자도 보고, 참가자는 고를 수 없다', async () => {
      const { code, token } = await create();
      const guest = await join(code);
      const choose = (by: string, frameId: number) =>
        request(app.getHttpServer())
          .put(`/rooms/${code}/frame`)
          .set('Authorization', `Bearer ${by}`)
          .send({ frameId });
      await choose(token, 2).expect(409);
      await post(`/rooms/${code}/select`, token).expect(200);
      await choose(token, 2).expect(200);
      await choose(token, 2).expect(200);
      await choose(guest.token, 1).expect(403);
      await choose(token, 3).expect(400);
      expect((await get(code)).body).toMatchObject({
        status: 'SELECTING',
        frameId: 2,
      });
      await post(`/rooms/${code}/start`, token, { frameId: 2 }).expect(200);
      await choose(token, 1).expect(409);
    });

    it('프레임을 고르는 동안에는 자리가 남아도 입장할 수 없다', async () => {
      const { code, token } = await create();
      const guest = await join(code);
      await post(`/rooms/${code}/select`, token).expect(200);
      await post(`/rooms/${code}/join`).expect(409);
      await post(`/rooms/${code}/leave`, guest.token).expect(200);
      expect((await get(code)).body).toMatchObject({ joinedCount: 1 });
      await post(`/rooms/${code}/join`).expect(409);
      // 마감한 뒤 친구가 나가도 남은 사람끼리 진행할 수 있다.
      await post(`/rooms/${code}/start`, token, { frameId: 1 }).expect(200);
    });
  });

  describe('프레임 확정', () => {
    it('입장을 마감한 뒤 방장만 할 수 있다', async () => {
      const { code, token } = await create();
      const start = `/rooms/${code}/start`;
      const guest = await join(code);
      await post(start, token, { frameId: 1 }).expect(409);
      await post(`/rooms/${code}/select`, token).expect(200);
      await post(start, guest.token, { frameId: 1 }).expect(403);
      await post(start, 'wrong', { frameId: 1 }).expect(401);
      await post(start, token, { frameId: 3 }).expect(400);
      await post(start, token, { frameId: 1 }).expect(200);
    });
  });

  describe('만료: 촬영 없이 10분', () => {
    it('9분에는 열려 있고 10분이 지나면 만료된다', async () => {
      const { code, token } = await create();
      await join(code);
      await passMinutes(code, 9);
      expect((await get(code)).body).toMatchObject({ status: 'WAITING' });
      await passMinutes(code, 1);
      expect((await get(code)).body).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'NOT_STARTED',
      });
      await post(`/rooms/${code}/join`).expect(410);
      await post(`/rooms/${code}/start`, token, { frameId: 1 }).expect(410);
    });

    it('프레임을 고르는 중이어도 10분이 지나면 만료된다', async () => {
      const { code, token } = await create();
      await join(code);
      await post(`/rooms/${code}/select`, token).expect(200);
      await passMinutes(code, 10);
      expect((await get(code)).body).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'NOT_STARTED',
      });
    });

    it('아무도 조회하지 않아도 정기 작업이 만료시킨다', async () => {
      const { code } = await create();
      await passMinutes(code, 10);
      await app.get(RoomExpiryService).expireAllDue();
      const [rows] = await pool.execute<RowDataPacket[]>(
        'SELECT status, expired_reason FROM room WHERE code = ?',
        [code],
      );
      expect(rows[0]).toMatchObject({
        status: 'EXPIRED',
        expired_reason: 'NOT_STARTED',
      });
    });

    it('촬영을 시작한 방은 10분이 지나도 만료되지 않는다', async () => {
      const { code, token } = await create();
      await join(code);
      await post(`/rooms/${code}/select`, token).expect(200);
      await post(`/rooms/${code}/start`, token, { frameId: 1 }).expect(200);
      await passMinutes(code, 11);
      expect((await get(code)).body).toMatchObject({ status: 'SHOOTING' });
    });
  });

  describe('실시간 알림', () => {
    interface State {
      status: string;
      joinedCount: number;
      frameId: number | null;
      expiredReason: string | null;
    }
    const sockets: Socket[] = [];
    afterEach(() => sockets.splice(0).forEach((socket) => socket.close()));

    const connect = (code: string, token: string) => {
      const { port } = app.getHttpServer().address() as { port: number };
      const socket = io(`http://127.0.0.1:${port}`, {
        auth: { code, token },
        forceNew: true,
        reconnection: false,
      });
      sockets.push(socket);
      const states: State[] = [];
      socket.on('room:state', (state: State) => states.push(state));
      return { socket, states };
    };
    const last = (states: State[]) => states.at(-1);

    it('참가자가 아니면 연결을 거절한다', async () => {
      const room = await create();
      const other = await create();
      for (const [code, token] of [
        [room.code, 'wrong'],
        [room.code, other.token],
        ['no-such-room', room.token],
      ]) {
        const { socket, states } = connect(code, token);
        const error = await new Promise<Error>((resolve) =>
          socket.on('connect_error', resolve),
        );
        expect(error.message).toBe('UNAUTHORIZED');
        expect(states).toHaveLength(0);
      }
    });

    it('연결하면 지금 상태를 받고, 친구의 입장과 나가기를 바로 안다', async () => {
      const { code, token } = await create();
      const host = connect(code, token);
      await vi.waitFor(() => expect(last(host.states)?.joinedCount).toBe(1));

      const { token: guestToken } = await join(code);
      await vi.waitFor(() => expect(last(host.states)?.joinedCount).toBe(2));

      const guest = connect(code, guestToken);
      await vi.waitFor(() => expect(last(guest.states)?.joinedCount).toBe(2));
      await post(`/rooms/${code}/leave`, guestToken).expect(200);
      await vi.waitFor(() => expect(last(host.states)?.joinedCount).toBe(1));
      // 나간 사람은 더는 알림을 받지 못한다.
      await vi.waitFor(() => expect(guest.socket.connected).toBe(false));
      expect(host.socket.connected).toBe(true);
    });

    it('방장이 고르는 프레임과 촬영 시작이 참가자에게 바로 보인다', async () => {
      const { code, token } = await create();
      const guest = connect(code, (await join(code)).token);
      await post(`/rooms/${code}/select`, token).expect(200);
      await vi.waitFor(() =>
        expect(last(guest.states)?.status).toBe('SELECTING'),
      );
      await request(app.getHttpServer())
        .put(`/rooms/${code}/frame`)
        .set('Authorization', `Bearer ${token}`)
        .send({ frameId: 2 })
        .expect(200);
      await vi.waitFor(() => expect(last(guest.states)?.frameId).toBe(2));
      await post(`/rooms/${code}/start`, token, { frameId: 2 }).expect(200);
      await vi.waitFor(() =>
        expect(last(guest.states)?.status).toBe('SHOOTING'),
      );
    });

    it('요청이 몰려도 마지막에 받은 상태가 최신이고, 다른 방에는 알리지 않는다', async () => {
      const { code, token } = await create();
      const other = await create();
      const host = connect(code, token);
      const stranger = connect(other.code, other.token);
      await vi.waitFor(() => {
        expect(host.states).toHaveLength(1);
        expect(stranger.states).toHaveLength(1);
      });
      await Promise.all(
        Array.from({ length: 10 }, () => post(`/rooms/${code}/join`)),
      );
      await post(`/rooms/${code}/select`, token).expect(200);
      await vi.waitFor(() =>
        expect(last(host.states)).toMatchObject({
          status: 'SELECTING',
          joinedCount: 3,
        }),
      );
      const counts = host.states.map((state) => state.joinedCount);
      expect(counts).toEqual(counts.toSorted((a, b) => a - b));
      expect(stranger.states).toHaveLength(1);
    });

    it('먼저 읽은 옛 상태가 늦게 준비돼도 최신 상태를 덮지 않는다', async () => {
      const { code, token } = await create();
      const host = connect(code, token);
      await vi.waitFor(() => expect(host.states).toHaveLength(1));

      // 첫 알림은 WAITING을 읽은 뒤 200ms 늦게 끝난다. 그사이 방이 바뀐다.
      const rooms = app.get(RoomService);
      const read = rooms.get.bind(rooms);
      const slow = vi.spyOn(rooms, 'get').mockImplementationOnce(async (c) => {
        const old = await read(c);
        await setStatus(code, 'SELECTING');
        await new Promise((resolve) => setTimeout(resolve, 200));
        return old;
      });
      const gateway = app.get(RoomGateway);
      const first = gateway.publish(code);
      await vi.waitFor(async () =>
        expect((await read(code)).status).toBe('SELECTING'),
      );
      await Promise.all([first, gateway.publish(code)]);
      slow.mockRestore();

      await vi.waitFor(() => expect(host.states).toHaveLength(3));
      expect(host.states.map((state) => state.status)).toEqual([
        'WAITING',
        'WAITING',
        'SELECTING',
      ]);
    });

    it('방이 만료되면 이유를 알리고 연결을 끊는다', async () => {
      const timedOut = await create();
      const a = connect(timedOut.code, timedOut.token);
      await vi.waitFor(() => expect(a.states).toHaveLength(1));
      await passMinutes(timedOut.code, 10);
      await app.get(RoomExpiryService).expireAllDue();
      await vi.waitFor(() => expect(a.socket.connected).toBe(false));
      expect(last(a.states)?.expiredReason).toBe('NOT_STARTED');

      const { code, token } = await create();
      const guest = connect(code, (await join(code)).token);
      await vi.waitFor(() => expect(guest.states).not.toHaveLength(0));
      await setStatus(code, 'COMPLETED');
      await post(`/rooms/${code}/leave`, token).expect(200);
      await vi.waitFor(() => expect(guest.socket.connected).toBe(false));
      expect(last(guest.states)?.expiredReason).toBe('HOST_LEFT');
    });
  });

  describe('만료: 1회성 링크', () => {
    it.each(['UPLOADING', 'COMPOSING', 'COMPLETED', 'CANCELLED', 'FAILED'])(
      '촬영이 끝난 %s 상태에서는 자리가 남아도 링크로 입장할 수 없다',
      async (status) => {
        const { code } = await create();
        await join(code);
        await setStatus(code, status);
        await post(`/rooms/${code}/join`).expect(410);
        expect(await participants(code)).toBe(2);
        // 이미 참가한 사람이 결과를 받을 수 있게 방은 열려 있다.
        expect((await get(code)).body).toMatchObject({ status });
      },
    );
  });

  describe('만료: 방장이 나감', () => {
    it.each(['UPLOADING', 'COMPOSING', 'COMPLETED'])(
      '촬영이 끝난 %s 상태에서 방장이 나가면 바로 만료된다',
      async (status) => {
        const { code, token } = await create();
        await join(code);
        await setStatus(code, status);
        const left = await post(`/rooms/${code}/leave`, token).expect(200);
        expect(left.body).toMatchObject({
          status: 'EXPIRED',
          expiredReason: 'HOST_LEFT',
        });
      },
    );

    it.each(['WAITING', 'SELECTING', 'SHOOTING'])(
      '촬영이 끝나지 않은 %s 상태에서는 만료되지 않는다',
      async (status) => {
        const { code, token } = await create();
        await setStatus(code, status);
        const left = await post(`/rooms/${code}/leave`, token).expect(200);
        expect(left.body).toMatchObject({ status });
      },
    );

    it('손님이 나가면 만료되지 않는다', async () => {
      const { code } = await create();
      const guest = await join(code);
      await setStatus(code, 'COMPLETED');
      const left = await post(`/rooms/${code}/leave`, guest.token).expect(200);
      expect(left.body).toMatchObject({ status: 'COMPLETED' });
    });
  });
});
