import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IceService } from './ice.service.js';

const KEYS = {
  CLOUDFLARE_TURN_KEY_ID: 'key-id',
  CLOUDFLARE_TURN_API_TOKEN: 'api-token',
};
const STUN = { urls: ['stun:stun.test:3478'] };
const RELAY = {
  urls: ['turn:turn.test:3478'],
  username: 'u',
  credential: 'c',
};

/** 실행하는 컴퓨터의 .env와 상관없이 정해진 설정만 쓴다. */
function serviceWith(values: Record<string, string>) {
  const config = {
    get: (key: string, fallback: string) => values[key] ?? fallback,
  };
  return new IceService(config as unknown as ConfigService);
}

describe('IceService', () => {
  const fetchMock = vi.fn<typeof fetch>();
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    logged = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('키가 없으면 Cloudflare에 묻지 않는다', async () => {
    const service = serviceWith({ STUN_URLS: STUN.urls[0] });
    expect(await service.serversFor(1)).toEqual([STUN]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('3시간짜리 접속 정보를 받아 전한다', async () => {
    fetchMock.mockResolvedValue(Response.json({ iceServers: [RELAY] }));
    const service = serviceWith({ STUN_URLS: STUN.urls[0], ...KEYS });
    const servers = await service.serversFor(1);
    expect(servers).toEqual([STUN, RELAY]);
    expect(JSON.stringify(servers)).not.toContain('api-token');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://rtc.live.cloudflare.com/v1/turn/keys/key-id/credentials/generate-ice-servers',
    );
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer api-token' });
    expect(init?.body).toBe('{"ttl":10800}');
  });

  it('한 번 실패하면 다시 묻는다', async () => {
    fetchMock.mockRejectedValueOnce(new Error('끊김'));
    fetchMock.mockResolvedValueOnce(Response.json({ iceServers: [RELAY] }));
    expect(await serviceWith(KEYS).serversFor(1)).toEqual([RELAY]);
  });

  it('계속 실패해도 통화는 막지 않고, 기록에 키를 남기지 않는다', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response('', { status: 401 })),
    );
    const service = serviceWith({ STUN_URLS: STUN.urls[0], ...KEYS });
    expect(await service.serversFor(1)).toEqual([STUN]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logged.mock.calls)).toContain('401');
    expect(JSON.stringify(logged.mock.calls)).not.toContain('api-token');
  });

  it('고정된 아이디를 쓰는 서버는 주소만 적어도 된다', async () => {
    const service = serviceWith({
      TURN_URLS: ' relay.test:3478 ',
      TURN_USERNAME: 'u',
      TURN_PASSWORD: 'p',
    });
    expect(await service.serversFor(1)).toEqual([
      {
        urls: [
          'turn:relay.test:3478?transport=udp',
          'turn:relay.test:3478?transport=tcp',
        ],
        username: 'u',
        credential: 'p',
      },
    ]);
  });

  it('주소만 있고 비밀번호가 없으면 시작할 때 알려 준다', () => {
    expect(() =>
      serviceWith({ TURN_URLS: 'relay.test:3478', TURN_USERNAME: 'u' }),
    ).toThrow('TURN_PASSWORD');
  });

  it('하나만 채우면 시작할 때 알려 준다', () => {
    expect(() => serviceWith({ CLOUDFLARE_TURN_KEY_ID: 'key-id' })).toThrow(
      'CLOUDFLARE_TURN_API_TOKEN',
    );
  });
});
