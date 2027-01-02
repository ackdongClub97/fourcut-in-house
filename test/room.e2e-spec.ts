import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import ffmpegStatic from 'ffmpeg-static';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types.js';

process.env.DB_NAME = 'fourcut_test'; // 개발용 DB는 건드리지 않는다
// 실제로 접속하지 않는 시험용 주소와 값
process.env.STUN_URLS = 'stun:stun.test:3478';
process.env.TURN_URLS = 'turn:turn.test:3478';
process.env.TURN_SECRET = 'test-only';
process.env.CLOUDFLARE_TURN_KEY_ID = '';
process.env.CLOUDFLARE_TURN_API_TOKEN = '';
const storageRoot = mkdtempSync(joinPath(tmpdir(), 'fourcut-test-'));
process.env.STORAGE_ROOT = storageRoot;
const { AppModule } = await import('../src/app.module.js');
const { DB_POOL } = await import('../src/database/database.module.js');
const { RoomExpiryService } =
  await import('../src/room/room-expiry.service.js');

const { RoomGateway } = await import('../src/room/room.gateway.js');
const { CutsService } = await import('../src/room/cuts.service.js');
const { VideoService } = await import('../src/room/video.service.js');
const { ShootingService } = await import('../src/room/shooting.service.js');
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
  afterAll(async () => {
    await app.close();
    rmSync(storageRoot, { recursive: true });
  });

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
    it('방장만 입장을 마감할 수 있다', async () => {
      const { code, token } = await create();
      const select = `/rooms/${code}/select`;
      const guest = await join(code);
      await post(select, guest.token).expect(403);
      await post(select, 'wrong').expect(401);
      const closed = await post(select, token).expect(200);
      expect(closed.body).toMatchObject({ status: 'SELECTING' });
      await post(select, token).expect(200);
    });

    it('방장 혼자서도 촬영을 시작할 수 있고, 친구는 들어올 수 없다', async () => {
      const { code, token } = await create();
      await post(`/rooms/${code}/select`, token).expect(200);
      await post(`/rooms/${code}/join`).expect(409);
      const started = await post(`/rooms/${code}/start`, token, {
        frameId: 1,
      }).expect(200);
      expect(started.body).toMatchObject({
        status: 'SHOOTING',
        joinedCount: 1,
      });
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

  describe('사진 모으기와 4컷 고르기', () => {
    const jpeg = (size = 100) =>
      Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(size, 1)]);
    const put = (path: string, token: string, body: Buffer | object) =>
      request(app.getHttpServer())
        .put(path)
        .set('Authorization', `Bearer ${token}`)
        .set(
          'Content-Type',
          Buffer.isBuffer(body) ? 'image/jpeg' : 'application/json',
        )
        .send(body);
    const read = (path: string, token: string) =>
      request(app.getHttpServer())
        .get(path)
        .set('Authorization', `Bearer ${token}`);
    const photo = (
      code: string,
      token: string,
      cutNo: number,
      body: Buffer = jpeg(),
    ) => put(`/rooms/${code}/cuts/${cutNo}/photo`, token, body);
    const state = async (code: string) =>
      (await get(code)).body as {
        status: string;
        pick: { cutNos: number[]; filter: string } | null;
      };
    /** 방장과 친구가 촬영을 시작한 방 */
    const shooting = async () => {
      const { code, token: host } = await create();
      const { token: guest } = await join(code);
      await post(`/rooms/${code}/select`, host).expect(200);
      await post(`/rooms/${code}/start`, host, { frameId: 1 }).expect(200);
      return { code, host, guest };
    };
    /** 촬영이 끝난 지 정해진 시간이 지난 것으로 바꾼다. */
    const endShooting = (code: string, secondsAgo = 0) =>
      pool.execute(
        `UPDATE room SET status = 'UPLOADING',
                         first_shot_at = NOW(3) - INTERVAL ? SECOND
          WHERE code = ?`,
        [142 + secondsAgo, code],
      );
    const uploaded = (code: string, token: string) =>
      post(`/rooms/${code}/uploaded`, token).expect(204);
    /** 1~5번 컷을 찍은 고르기 단계의 방 */
    const picking = async (cuts = [1, 2, 3, 4, 5]) => {
      const room = await shooting();
      for (const no of cuts) await photo(room.code, room.host, no).expect(204);
      await photo(room.code, room.guest, cuts[0]).expect(204);
      await endShooting(room.code);
      await uploaded(room.code, room.host);
      await uploaded(room.code, room.guest);
      return room;
    };
    const pick = (cutNos: unknown[], more = {}) => ({
      step: 'decorate',
      cutNos,
      filter: 'mono',
      background: { type: 'original' },
      ...more,
    });
    const files = (code: string) => {
      const dir = joinPath(storageRoot, 'rooms', code);
      return existsSync(dir) ? readdirSync(dir).sort() : [];
    };

    it('모두 올리면 고르기로 넘어가고, 누가 찍은 컷인지 알 수 있다', async () => {
      const { code, host, guest } = await shooting();
      await photo(code, host, 1).expect(204);
      await photo(code, host, 1).expect(204); // 다시 보내도 괜찮다
      await photo(code, guest, 8).expect(204);
      await uploaded(code, host); // 촬영 중에는 세지 않는다
      await endShooting(code);
      await uploaded(code, guest);
      expect((await state(code)).status).toBe('UPLOADING');
      await uploaded(code, host);
      expect((await state(code)).status).toBe('PICKING');
      const { body } = await read(`/rooms/${code}/cuts`, guest).expect(200);
      expect(body).toEqual({
        slots: [1, 2],
        photos: [
          { slotNo: 1, cutNo: 1 },
          { slotNo: 2, cutNo: 8 },
        ],
      });
      await photo(code, host, 2).expect(409); // 고르기 시작하면 바뀌지 않는다
    });

    it('사진은 그 방의 참가자만 올리고 볼 수 있다', async () => {
      const { code, host, guest } = await shooting();
      const other = await create();
      await photo(code, other.token, 1).expect(401);
      await photo(code, host, 1).expect(204);
      const path = `/rooms/${code}/cuts/1/photos/1`;
      await read(path, other.token).expect(401);
      await read(path, '').expect(401);
      await read(`/rooms/${code}/cuts`, other.token).expect(401);
      const { headers, body } = await read(path, guest).expect(200);
      expect(body).toEqual(jpeg());
      expect(headers['content-type']).toBe('image/jpeg');
      expect(headers['cache-control']).toBe('private, no-store');
      await read(`/rooms/${code}/cuts/2/photos/1`, guest).expect(404);
      await read(`/rooms/${code}/cuts/..%2f1/photos/1`, guest).expect(404);
    });

    it('JPEG가 아니거나 너무 크거나 없는 컷이면 거절한다', async () => {
      const { code, host } = await shooting();
      await photo(code, host, 1, Buffer.from('<html></html>')).expect(400);
      await photo(code, host, 1, jpeg(5 * 1024 * 1024)).expect(413);
      await photo(code, host, 9).expect(400);
      expect(files(code)).toEqual([]);
    });

    it('끊긴 사람은 1분만 기다리고, 나간 사람은 기다리지 않는다', async () => {
      const { code, host, guest } = await shooting();
      await photo(code, host, 1).expect(204);
      await endShooting(code, 55);
      await uploaded(code, host);
      await app.get(CutsService).checkUploads();
      expect((await state(code)).status).toBe('UPLOADING');
      await endShooting(code, 61);
      await app.get(CutsService).checkUploads();
      expect((await state(code)).status).toBe('PICKING');

      const second = await shooting();
      await photo(second.code, second.host, 1).expect(204);
      await endShooting(second.code);
      await uploaded(second.code, second.host);
      await post(`/rooms/${second.code}/leave`, second.guest).expect(200);
      await app.get(CutsService).checkUploads();
      expect((await state(second.code)).status).toBe('PICKING');
      expect(guest).not.toBe(second.guest);
    });

    it('올라온 사진이 하나도 없으면 실패로 끝난다', async () => {
      const { code, host, guest } = await shooting();
      await endShooting(code);
      await uploaded(code, host);
      await uploaded(code, guest);
      expect((await state(code)).status).toBe('FAILED');
    });

    it('방장이 고르는 내용이 모두에게 보이고, 확정은 방장만 할 수 있다', async () => {
      const { code, host, guest } = await picking();
      const path = `/rooms/${code}/pick`;
      await put(path, guest, pick([1])).expect(403);
      await put(path, host, pick([3, 1])).expect(204);
      expect((await state(code)).pick).toMatchObject({
        cutNos: [3, 1],
        filter: 'mono',
      });
      await post(path, guest, pick([1, 2, 3, 4])).expect(403);
      for (const wrong of [
        pick([1, 2, 3]),
        pick([1, 1, 2, 3]),
        pick([1, 2, 3, 8]), // 아무도 찍지 않은 컷
        pick([1, 2, 3, '4']),
        pick([1, 2, 3, 4], { filter: 'x' }),
        pick([1, 2, 3, 4], { background: { type: 'color', color: 'url(x)' } }),
        pick([1, 2, 3, 4], { background: { type: 'photo', id: '../x' } }),
      ]) {
        await post(path, host, wrong).expect(400);
      }
      const done = await post(path, host, pick([4, 2, 1, 5])).expect(200);
      expect(done.body).toMatchObject({ status: 'COMPOSING' });
      // 확정한 뒤에는 바꿀 수 없다.
      await post(path, host, pick([1, 2, 3, 4])).expect(200);
      await put(path, host, pick([1])).expect(409);
      expect((await state(code)).pick?.cutNos).toEqual([4, 2, 1, 5]);
    });

    it('동시에 확정해도 하나만 남고, 모두 같은 답을 받는다', async () => {
      const { code, host } = await picking();
      const answers = await Promise.all(
        [
          [1, 2, 3, 4],
          [5, 4, 3, 2],
          [2, 3, 4, 5],
        ].map((cutNos) => post(`/rooms/${code}/pick`, host, pick(cutNos))),
      );
      const picked = answers.map(
        ({ body }) => (body as { pick: { cutNos: number[] } }).pick.cutNos,
      );
      expect(new Set(picked.map(String)).size).toBe(1);
    });

    describe('100초 타이머', () => {
      const pickUntil = async (code: string) =>
        Date.parse(((await get(code)).body as { pickUntil: string }).pickUntil);
      const passSeconds = (code: string, seconds: number) =>
        pool.execute(
          'UPDATE room SET pick_until = pick_until - INTERVAL ? SECOND WHERE code = ?',
          [seconds, code],
        );
      const check = () => app.get(CutsService).confirmOverdue();

      it('고르기와 꾸미기를 합쳐 100초이고, 그 전에는 확정하지 않는다', async () => {
        const { code, host } = await picking();
        const until = await pickUntil(code);
        const left = until - (await app.get(ShootingService).now());
        expect(left).toBeGreaterThan(97_000);
        expect(left).toBeLessThanOrEqual(100_000);
        await put(`/rooms/${code}/pick`, host, pick([1])).expect(204);
        expect(await pickUntil(code)).toBe(until); // 화면을 오가도 늘지 않는다
        await passSeconds(code, 95);
        await check();
        expect((await state(code)).status).toBe('PICKING');
      });

      it('끝나면 고른 컷과 꾸민 내용은 그대로 두고 모자란 컷만 채운다', async () => {
        const { code, host } = await picking();
        const background = { type: 'color', color: '#ffd6e0' };
        await put(
          `/rooms/${code}/pick`,
          host,
          pick([5, 3], { step: 'cuts', background }),
        ).expect(204);
        await passSeconds(code, 100);
        await check();
        const done = await state(code);
        expect(done.status).toBe('COMPOSING');
        expect(done.pick).toEqual(pick([5, 3, 1, 2], { background }));
        // 뒤늦게 눌러도 바뀌지 않는다.
        await put(`/rooms/${code}/pick`, host, pick([1])).expect(409);
        await post(`/rooms/${code}/pick`, host, pick([1, 2, 3, 4])).expect(200);
        expect((await state(code)).pick?.cutNos).toEqual([5, 3, 1, 2]);
      });

      it('아무것도 고르지 않았으면 많은 사람이 찍힌 컷부터 쓴다', async () => {
        const { code } = await picking([8, 1, 2, 3, 4]); // 8번만 둘 다 찍혔다
        await passSeconds(code, 100);
        await check();
        expect((await state(code)).pick).toEqual({
          step: 'decorate',
          cutNos: [1, 2, 3, 8],
          filter: 'none',
          background: { type: 'original' },
        });
      });

      it('찍힌 컷이 모자라면 있는 것만, 배경 사진은 마지막에 올린 것을 쓴다', async () => {
        const { code, host } = await picking([2, 6]);
        const save = async () =>
          (
            (await put(`/rooms/${code}/background`, host, jpeg()).expect(200))
              .body as { id: string }
          ).id;
        const background = { type: 'photo', id: await save() };
        await put(`/rooms/${code}/pick`, host, pick([6], { background }));
        const latest = await save();
        await passSeconds(code, 100);
        await check();
        expect((await state(code)).pick).toMatchObject({
          cutNos: [6, 2],
          background: { type: 'photo', id: latest },
        });
      });
    });

    it('찍힌 컷이 4개보다 적으면 있는 것만 고른다', async () => {
      const { code, host } = await picking([2, 6]);
      await post(`/rooms/${code}/pick`, host, pick([2])).expect(400);
      await post(`/rooms/${code}/pick`, host, pick([6, 2])).expect(200);
    });

    it('배경 사진은 방장만 올리고, 바꾸면 앞의 사진은 지운다', async () => {
      const { code, host, guest } = await picking();
      const path = `/rooms/${code}/background`;
      await put(path, guest, jpeg()).expect(403);
      const save = async (body: Buffer) =>
        ((await put(path, host, body).expect(200)).body as { id: string }).id;
      const first = await save(jpeg(10));
      const second = await save(jpeg(20));
      const background = { type: 'photo', id: second };
      await put(`/rooms/${code}/pick`, host, pick([1], { background })).expect(
        204,
      );
      const { body } = await read(`${path}/${second}`, guest).expect(200);
      expect(body).toEqual(jpeg(20));
      await read(`${path}/${first}`, guest).expect(404);
      expect(files(code).filter((f) => f.startsWith('background'))).toEqual([
        `background-${second}.jpg`,
      ]);
    });

    describe('네컷 영상', () => {
      const ffmpeg = (options: string, ...args: string[]) => {
        const { stdout, stderr, status } = spawnSync(
          ffmpegStatic as unknown as string,
          ['-hide_banner', '-loglevel', 'error'].concat(
            options.split(' '),
            args,
          ),
          { maxBuffer: 1e9 },
        );
        if (status !== 0) throw new Error(stderr.toString());
        return Buffer.from(stdout);
      };
      /** 6초 영상. 처음 1초는 초록이고, 그 뒤로는 왼쪽이 빨강, 오른쪽이 파랑이다. */
      const clip = (format: 'mp4' | 'webm') =>
        ffmpeg(
          '-f lavfi -i color=c=red:s=320x180:r=15:d=6 -vf',
          "drawbox=x=160:w=160:h=180:c=blue:t=fill,drawbox=w=320:h=180:c=lime:t=fill:enable='lt(t,1)'",
          ...(format === 'mp4'
            ? '-c:v libx264 -movflags frag_keyframe+empty_moov -f mp4 -'
            : '-c:v libvpx -f webm -'
          ).split(' '),
        );
      const yellow = ffmpeg(
        '-f lavfi -i color=c=yellow:s=90x160:d=1 -frames:v 1 -f mjpeg -',
      );
      const sendClip = (
        code: string,
        token: string,
        cutNo: number,
        body: Buffer,
      ) => put(`/rooms/${code}/cuts/${cutNo}/clip`, token, body);
      const done = (code: string, token: string) =>
        post(`/rooms/${code}/clips-uploaded`, token).expect(204);
      const save = (code: string, token: string) =>
        post(`/rooms/${code}/video`, token);
      const work = () => app.get(VideoService).work();
      const result = async (code: string) =>
        (await get(code)).body as { status: string; videoReady: boolean };
      const finished = (code: string) =>
        vi.waitFor(
          async () => {
            await work();
            const room = await result(code);
            expect(room.status).toBe('COMPLETED');
            return room;
          },
          { timeout: 20_000, interval: 100 },
        );
      /** 1~4번 컷을 고르고 확정한 방. 친구의 사진은 1번 컷에만 있다. */
      const confirmed = async (body?: Buffer) => {
        const { code, token: host } = await create();
        const { token: guest } = await join(code);
        await post(`/rooms/${code}/select`, host).expect(200);
        await post(`/rooms/${code}/start`, host, { frameId: 1 }).expect(200);
        for (const no of [1, 2, 3, 4]) {
          await photo(code, host, no, body).expect(204);
        }
        await photo(code, guest, 1, body).expect(204);
        await endShooting(code);
        await uploaded(code, host);
        await uploaded(code, guest);
        const confirm = () =>
          post(
            `/rooms/${code}/pick`,
            host,
            pick([1, 2, 3, 4], { filter: 'none' }),
          ).expect(200);
        return { code, host, guest, confirm };
      };
      /** 영상에서 한 장면의 색을 읽는다. */
      const reader = (video: Buffer, frame: number) => {
        const file = joinPath(storageRoot, `check-${frame}.mp4`);
        writeFileSync(file, video);
        const raw = ffmpeg(
          `-i ${file} -vf select=eq(n\\,${frame}) -frames:v 1 -pix_fmt rgb24 -f rawvideo -`,
        );
        expect(raw).toHaveLength(720 * 2208 * 3);
        return (x: number, y: number) => {
          const at = (y * 720 + x) * 3;
          return [...raw.subarray(at, at + 3)].map((v) => Math.round(v / 51));
        };
      };

      it('찍기 전 5초를 거울 방향으로 넣고, 영상이 없으면 사진으로 채운다', async () => {
        const { code, host, guest, confirm } = await confirmed(yellow);
        await sendClip(code, host, 1, clip('mp4')).expect(204);
        await confirm();
        await sendClip(code, host, 2, clip('webm')).expect(204);
        await done(code, host);
        await save(code, host).expect(204);
        await work();
        expect(await result(code)).toMatchObject({
          status: 'COMPOSING', // 친구의 영상을 기다린다
          videoReady: false,
        });
        await done(code, guest);
        await save(code, guest).expect(204); // 친구가 또 눌러도 한 번만 만든다
        expect((await finished(code)).videoReady).toBe(true);
        await save(code, host).expect(204);
        expect((await result(code)).status).toBe('COMPLETED');

        const path = `/rooms/${code}/video`;
        await read(path, 'wrong').expect(401);
        const { body, headers } = await read(path, guest).expect(200);
        expect(headers['content-type']).toBe('video/mp4');
        for (const frame of [0, 149]) {
          const color = reader(body as Buffer, frame);
          const second = 36 + 486 + 24; // 2번째 컷의 위쪽 끝
          expect(color(10, 10)).toEqual([0, 0, 0]); // 프레임
          expect(color(80, 280)).toEqual([0, 0, 5]); // 방장 왼쪽은 파랑
          expect(color(320, 280)).toEqual([5, 0, 0]);
          expect(color(500, 280)).toEqual([5, 5, 0]); // 친구는 사진
          expect(color(80, second + 240)).toEqual([0, 0, 5]);
          expect(color(500, second + 240)).toEqual([1, 1, 1]); // 빈칸
        }
        // 이미 만든 뒤에는 바뀌지 않는다.
        await sendClip(code, guest, 1, clip('mp4')).expect(409);
      }, 30_000);

      it('저장을 누르기 전에는 만들지 않고, 참가자만 확정한 뒤에 누를 수 있다', async () => {
        const { code, host, guest, confirm } = await confirmed(yellow);
        await save(code, host).expect(409);
        await confirm();
        await done(code, host);
        await done(code, guest);
        await save(code, 'wrong').expect(401);
        await work();
        const [rows] = await pool.execute<RowDataPacket[]>(
          'SELECT status, video_attempts FROM room WHERE code = ?',
          [code],
        );
        expect(rows[0]).toEqual({ status: 'COMPOSING', video_attempts: 0 });
      });

      it('영상은 그 방의 참가자만, 정해진 형식으로만 올린다', async () => {
        const { code, host } = await confirmed();
        const other = await create();
        const path = `/rooms/${code}/video`;
        await sendClip(code, other.token, 1, clip('mp4')).expect(401);
        await sendClip(code, host, 9, clip('mp4')).expect(400);
        await sendClip(code, host, 1, Buffer.from('#EXTM3U\nfile')).expect(400);
        const tooBig = Buffer.alloc(20 * 1024 * 1024 + 1);
        await sendClip(code, host, 1, tooBig).expect(413);
        await read(path, host).expect(404);
        expect(files(code).some((file) => file.endsWith('.clip'))).toBe(false);
      });

      it('끊긴 사람의 영상은 20초만 기다리고, 열 수 없는 영상은 사진으로 바꾼다', async () => {
        const { code, host, confirm } = await confirmed(yellow);
        const broken = Buffer.from(clip('mp4').subarray(0, 40));
        await sendClip(code, host, 1, broken).expect(204);
        await done(code, host);
        await confirm();
        await save(code, host).expect(204);
        await work();
        expect((await result(code)).status).toBe('COMPOSING');
        await pool.execute(
          'UPDATE room SET video_requested_at = video_requested_at - INTERVAL 20 SECOND WHERE code = ?',
          [code],
        );
        expect((await finished(code)).videoReady).toBe(true);
        const { body } = await read(`/rooms/${code}/video`, host).expect(200);
        expect(reader(body as Buffer, 0)(80, 280)).toEqual([5, 5, 0]);
      }, 30_000);

      it('세 번 실패하면 영상 없이 끝나고, 사진은 그대로 받을 수 있다', async () => {
        const { code, host, guest, confirm } = await confirmed(yellow);
        await confirm();
        const lost = joinPath(storageRoot, 'rooms', code, '2-1.jpg');
        rmSync(lost);
        await done(code, host);
        await done(code, guest);
        await save(code, guest).expect(204);
        expect((await finished(code)).videoReady).toBe(false);
        await read(`/rooms/${code}/video`, host).expect(404);
        await read(`/rooms/${code}/cuts/1/photos/1`, host).expect(200);
      }, 30_000);

      it('사진도 열 수 없으면 그 칸만 비운다', async () => {
        const { code, host, guest, confirm } = await confirmed(); // 가짜 사진
        await confirm();
        await done(code, host);
        await done(code, guest);
        await save(code, guest).expect(204);
        expect((await finished(code)).videoReady).toBe(true);
        const { body } = await read(`/rooms/${code}/video`, host).expect(200);
        expect(reader(body as Buffer, 75)(80, 280)).toEqual([1, 1, 1]);
      }, 30_000);

      it('만드는 중에 방장이 나가면 결과를 남기지 않는다', async () => {
        const { code, host, guest, confirm } = await confirmed(yellow);
        await sendClip(code, host, 1, clip('mp4')).expect(204);
        await confirm();
        await done(code, host);
        await done(code, guest);
        await save(code, host).expect(204);
        await vi.waitFor(
          async () => {
            void work();
            const [rows] = await pool.execute<RowDataPacket[]>(
              'SELECT video_attempts FROM room WHERE code = ?',
              [code],
            );
            expect(rows[0].video_attempts).toBe(1);
          },
          { interval: 20 },
        );
        await post(`/rooms/${code}/leave`, host).expect(200);
        await app.get(CutsService).deleteExpiredFiles();
        await app.get(VideoService).idle();
        expect((await state(code)).status).toBe('EXPIRED');
        expect(files(code)).toEqual([]);
      }, 30_000);
    });

    it('방이 만료되면 사진을 모두 지우고, 늦게 온 사진도 남기지 않는다', async () => {
      const { code, host, guest } = await picking();
      const other = await picking([1]);
      await put(`/rooms/${code}/background`, host, jpeg()).expect(200);
      expect(files(code)).toHaveLength(7);
      await post(`/rooms/${code}/leave`, host).expect(200);
      expect((await state(code)).status).toBe('EXPIRED');
      await read(`/rooms/${code}/cuts/1/photos/1`, guest).expect(410);
      await app.get(CutsService).deleteExpiredFiles();
      await photo(code, guest, 7).expect(410);
      expect(files(code)).toEqual([]);
      expect(files(other.code)).toHaveLength(2);
    });

    it('촬영 중에 방장이 나가면 그때까지 올린 사진도 지운다', async () => {
      const { code, host, guest } = await shooting();
      await photo(code, guest, 1).expect(204);
      await post(`/rooms/${code}/leave`, host).expect(200);
      await photo(code, guest, 2).expect(410);
      await app.get(CutsService).deleteExpiredFiles();
      expect(files(code)).toEqual([]);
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

    describe('촬영', () => {
      const shoot = async (friends: number) => {
        const { code, token } = await create();
        const tokens = [token];
        for (let i = 0; i < friends; i++) tokens.push((await join(code)).token);
        await post(`/rooms/${code}/select`, token).expect(200);
        const { body } = await post(`/rooms/${code}/start`, token, {
          frameId: 1,
        }).expect(200);
        return { code, tokens, times: (body as Shots).shotTimes };
      };
      interface Shots {
        shotTimes: string[];
      }
      /** 기다리는 대신 촬영 시각을 과거로 옮긴다. */
      const passSeconds = (code: string, seconds: number) =>
        pool.execute(
          `UPDATE room SET first_shot_at = first_shot_at - INTERVAL ? SECOND,
                           host_missing_since = host_missing_since - INTERVAL ? SECOND
            WHERE code = ?`,
          [seconds, seconds, code],
        );
      const status = async (code: string) =>
        ((await get(code)).body as { status: string }).status;
      const check = () => app.get(ShootingService).checkAll();

      it('20초 뒤부터 20초 간격으로 8번의 시각을 정하고, 모두 지나면 끝난다', async () => {
        const { code, tokens, times } = await shoot(0);
        const { socket } = connect(code, tokens[0]);
        const now = (await socket.emitWithAck('time:sync')) as number;
        const at = times.map((time) => Date.parse(time));
        expect(at[0] - now).toBeGreaterThan(17_000);
        expect(at[0] - now).toBeLessThanOrEqual(20_000);
        expect(at.map((time) => (time - at[0]) / 1000)).toEqual([
          0, 20, 40, 60, 80, 100, 120, 140,
        ]);
        await passSeconds(code, 155); // 8번째 컷 전
        expect(await status(code)).toBe('SHOOTING');
        await passSeconds(code, 7);
        expect(await status(code)).toBe('UPLOADING');
      });

      it('친구가 모두 나가도 계속하고, 방장이 나가면 바로 중단하고 만료된다', async () => {
        const { code, tokens } = await shoot(2);
        const friend = connect(code, tokens[2]);
        await vi.waitFor(() => expect(friend.states).toHaveLength(1));
        const leave = (token: string) =>
          post(`/rooms/${code}/leave`, token).expect(200);
        await leave(tokens[1]);
        expect(await status(code)).toBe('SHOOTING');
        await leave(tokens[0]);
        await vi.waitFor(() => expect(friend.socket.connected).toBe(false));
        expect(last(friend.states)).toMatchObject({
          status: 'EXPIRED',
          expiredReason: 'HOST_LEFT',
        });
        await post(`/rooms/${code}/join`).expect(410);
      });

      it('방장이 끊기면 30초를 기다리고, 돌아오지 않으면 친구가 있어도 만료된다', async () => {
        const { code, tokens } = await shoot(1);
        const enter = async (token: string, callId: string) => {
          const { socket } = connect(code, token);
          const peers = new Promise((resolve) =>
            socket.once('call:peers', resolve),
          );
          socket.emit('call:join', { callId, ready: true });
          await peers;
          return socket;
        };
        const missingSince = async () => {
          await check();
          const [rows] = await pool.execute<RowDataPacket[]>(
            'SELECT host_missing_since FROM room WHERE code = ?',
            [code],
          );
          return rows[0].host_missing_since as Date | null;
        };
        await enter(tokens[1], 'guest');
        expect(await missingSince()).not.toBeNull();
        await passSeconds(code, 28);
        await check();
        expect(await status(code)).toBe('SHOOTING');

        const host = await enter(tokens[0], 'host');
        expect(await missingSince()).toBeNull();
        await passSeconds(code, 31);
        await check();
        expect(await status(code)).toBe('SHOOTING');

        host.close();
        await vi.waitFor(async () =>
          expect(await missingSince()).not.toBeNull(),
        );
        await passSeconds(code, 31);
        await check();
        expect((await get(code)).body).toMatchObject({
          status: 'EXPIRED',
          expiredReason: 'HOST_LEFT',
        });
      });

      it('찍은 시각은 컷마다 처음 것만 남기고, 엉뚱한 값은 버린다', async () => {
        const { code, tokens, times } = await shoot(0);
        const { socket } = connect(code, tokens[0]);
        const first = Date.parse(times[0]);
        const send = (cutNo: unknown, capturedAt: unknown) =>
          socket.emit('cut:captured', { cutNo, capturedAt });
        send(1, first + 15);
        send(1, first + 40);
        send(2, first); // 20초 차이
        send(9, first + 160_000);
        send('3', first + 40_000);
        send(8, Date.parse(times[7]) - 5);
        const rows = await vi.waitFor(async () => {
          const [found] = await pool.execute<RowDataPacket[]>(
            'SELECT cut_no, captured_at FROM shot ORDER BY cut_no',
          );
          expect(found).toHaveLength(2);
          return found;
        });
        expect(rows.map((row) => row.cut_no as number)).toEqual([1, 8]);
      });
    });

    describe('통화', () => {
      interface Peer {
        callId: string;
        slotNo: number;
        ready: boolean;
      }
      const call = (code: string, token: string, callId: string) => {
        const { socket } = connect(code, token);
        const got = {
          peers: [] as Peer[],
          signals: [] as unknown[],
          left: [] as string[],
        };
        socket.on('call:peers', (peers: Peer[]) => (got.peers = peers));
        socket.on('rtc:signal', (signal) => got.signals.push(signal));
        socket.on('call:left', (id: string) => got.left.push(id));
        const ready = (value: boolean) =>
          socket.emit('call:join', { callId, ready: value });
        socket.on('connect', () => ready(true));
        return { socket, got, ready };
      };
      const ids = (peers: Peer[]) => peers.map((peer) => peer.callId).sort();

      it('연결 정보는 같은 방의 상대에게만 전달된다', async () => {
        const { code, token } = await create();
        const a = call(code, token, 'a');
        const b = call(code, (await join(code)).token, 'b');
        const c = call(code, (await join(code)).token, 'c');
        const other = await create();
        const x = call(other.code, other.token, 'x');
        await vi.waitFor(() => {
          expect(ids(a.got.peers)).toEqual(['a', 'b', 'c']);
          expect(ids(x.got.peers)).toEqual(['x']);
        });

        x.socket.emit('rtc:signal', { to: 'b', data: '다른 방' });
        a.socket.emit('rtc:signal', { to: 'x', data: '다른 방' });
        a.socket.emit('rtc:signal', { to: 'b', data: '안녕' });
        await vi.waitFor(() =>
          expect(b.got.signals).toEqual([{ from: 'a', data: '안녕' }]),
        );
        await x.socket.emitWithAck('call:leave'); // 앞의 메시지가 모두 처리됨
        expect(c.got.signals).toHaveLength(0);
        expect(x.got.signals).toHaveLength(0);
      });

      it('새로고침하면 새 통화로 바뀌고, 나가면 바로 알린다', async () => {
        const { code, token } = await create();
        const host = call(code, token, 'host');
        const { token: guestToken } = await join(code);
        const old = call(code, guestToken, 'old');
        await vi.waitFor(() =>
          expect(ids(host.got.peers)).toEqual(['host', 'old']),
        );
        call(code, guestToken, 'new');
        await vi.waitFor(() =>
          expect(ids(host.got.peers)).toEqual(['host', 'new']),
        );
        // 늦게 끊긴 옛 연결이 새 통화를 지우면 안 된다.
        old.socket.close();
        await post(`/rooms/${code}/leave`, guestToken).expect(200);
        await vi.waitFor(() => expect(host.got.left).toEqual(['new']));
        expect(ids(host.got.peers)).toEqual(['host']);
      });

      it('접속한 사람이 모두 카메라를 켜야 촬영을 시작할 수 있다', async () => {
        const { code, token } = await create();
        const host = call(code, token, 'host');
        const guest = call(code, (await join(code)).token, 'guest');
        await vi.waitFor(() => expect(host.got.peers).toHaveLength(2));
        await post(`/rooms/${code}/select`, token).expect(200);

        guest.ready(false);
        await vi.waitFor(() =>
          expect(host.got.peers.some((peer) => !peer.ready)).toBe(true),
        );
        const start = `/rooms/${code}/start`;
        await post(start, token, { frameId: 1 }).expect(409);
        // 연결이 끊긴 사람은 기다리지 않는다.
        guest.socket.close();
        await vi.waitFor(() => expect(host.got.peers).toHaveLength(1));
        await post(start, token, { frameId: 1 }).expect(200);
      });

      it('떠난 친구의 자리는 1분 뒤 비우고, 접속한 친구와 방장은 그대로 둔다', async () => {
        const { code } = await create();
        const here = call(code, (await join(code)).token, 'here');
        await vi.waitFor(() => expect(ids(here.got.peers)).toEqual(['here']));
        const gone = await join(code);
        const rooms = app.get(RoomService);
        const now = Date.now();
        const count = async () =>
          ((await get(code)).body as { joinedCount: number }).joinedCount;
        await rooms.removeMissingGuests(now);
        await rooms.removeMissingGuests(now + 59_000);
        expect(await count()).toBe(3);
        await rooms.removeMissingGuests(now + 61_000);
        expect(await count()).toBe(2);
        await post(`/rooms/${code}/leave`, gone.token).expect(401);
        // 빈자리에 다른 친구가 들어올 수 있다.
        expect((await join(code)).slotNo).toBe(3);

        // 입장을 마감한 뒤에는 끊겨 있어도 내보내지 않는다.
        here.socket.close();
        await setStatus(code, 'SELECTING');
        await rooms.removeMissingGuests(now + 62_000);
        await rooms.removeMissingGuests(now + 200_000);
        expect(await count()).toBe(3);
      });

      it('TURN 접속 정보는 참가자에게만, 시간이 정해진 값으로 준다', async () => {
        const { code, token } = await create();
        const ask = (by: string) =>
          request(app.getHttpServer())
            .get(`/rooms/${code}/ice`)
            .set('Authorization', `Bearer ${by}`);
        await ask('wrong').expect(401);
        const { body } = (await ask(token).expect(200)) as {
          body: { iceServers: { username: string; credential: string }[] };
        };
        const [, turn] = body.iceServers;
        const seconds = Number(turn.username.split(':')[0]) - Date.now() / 1000;
        expect(seconds).toBeGreaterThan(0);
        expect(seconds).toBeLessThanOrEqual(3 * 3600);
        expect(turn.credential).toBe(
          createHmac('sha1', 'test-only')
            .update(turn.username)
            .digest('base64'),
        );
        expect(JSON.stringify(body)).not.toContain('test-only');
      });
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
    it.each(['SHOOTING', 'UPLOADING', 'COMPOSING', 'COMPLETED'])(
      '촬영을 시작한 뒤 %s 상태에서 방장이 나가면 바로 만료된다',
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

    it.each(['WAITING', 'SELECTING'])(
      '촬영을 시작하지 않은 %s 상태에서는 만료되지 않는다',
      async (status) => {
        const { code, token } = await create();
        await join(code);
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
