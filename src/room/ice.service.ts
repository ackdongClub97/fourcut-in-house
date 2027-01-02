import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

const TURN_HOURS = 3;
const CLOUDFLARE_URL = 'https://rtc.live.cloudflare.com/v1/turn/keys';
const CLOUDFLARE_WAIT_MS = 4000;
const CLOUDFLARE_TRIES = 2;
const list = (value: string) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** 대시보드에서 복사한 host:port만 적어도 된다. UDP가 막힌 곳을 위해 TCP도 함께 쓴다. */
const turnUrlsOf = (address: string) =>
  /^turns?:/.test(address)
    ? [address]
    : [`turn:${address}?transport=udp`, `turn:${address}?transport=tcp`];

/**
 * 휴대폰끼리 서로를 찾고, 직접 이어지지 않으면 중계하는 서버의 주소.
 * 설정이 없으면 같은 네트워크 안에서만 연결된다.
 * .env는 시작할 때만 읽으므로, 바꾸면 서버를 다시 시작해야 한다.
 */
@Injectable()
export class IceService {
  private readonly logger = new Logger(IceService.name);
  private readonly stunUrls: string[];
  private readonly turnUrls: string[];
  private readonly turnSecret: string;
  private readonly turnUsername: string;
  private readonly turnPassword: string;
  private readonly cloudflareKeyId: string;
  private readonly cloudflareToken: string;

  constructor(@Inject(ConfigService) config: ConfigService) {
    this.stunUrls = list(config.get('STUN_URLS', ''));
    this.turnUrls = list(config.get('TURN_URLS', '')).flatMap(turnUrlsOf);
    this.turnSecret = config.get('TURN_SECRET', '').trim();
    this.turnUsername = config.get('TURN_USERNAME', '').trim();
    this.turnPassword = config.get('TURN_PASSWORD', '').trim();
    const canSignIn =
      this.turnSecret || (this.turnUsername && this.turnPassword);
    if (this.turnUrls.length && !canSignIn) {
      throw new Error(
        'TURN_URLS를 쓰려면 TURN_USERNAME과 TURN_PASSWORD, 또는 TURN_SECRET을 채워 주세요.',
      );
    }
    this.cloudflareKeyId = config.get('CLOUDFLARE_TURN_KEY_ID', '').trim();
    this.cloudflareToken = config.get('CLOUDFLARE_TURN_API_TOKEN', '').trim();
    if (!this.cloudflareKeyId !== !this.cloudflareToken) {
      throw new Error(
        'CLOUDFLARE_TURN_KEY_ID와 CLOUDFLARE_TURN_API_TOKEN을 함께 채워 주세요.',
      );
    }
    const relays = this.turnUrls.length > 0 || !!this.cloudflareKeyId;
    this.logger.log(
      relays
        ? '통화 중계 서버를 씁니다.'
        : '통화 중계 서버가 없습니다. 직접 이어지지 않는 네트워크에서는 통화할 수 없습니다.',
    );
  }

  async serversFor(participantId: number): Promise<IceServer[]> {
    const servers = this.ownServers(participantId);
    if (!this.cloudflareKeyId) return servers;
    return [...servers, ...(await this.cloudflareServers())];
  }

  /**
   * TURN_SECRET이 있으면 정해진 시간이 지나면 쓸 수 없는 비밀번호를 만든다(coturn의 use-auth-secret 방식).
   * 없으면 고정된 아이디와 비밀번호를 준다. 참가자가 볼 수 있으므로 시험할 때만 쓴다.
   */
  private ownServers(participantId: number): IceServer[] {
    const servers: IceServer[] = [];
    if (this.stunUrls.length) servers.push({ urls: this.stunUrls });
    if (this.turnUrls.length && !this.turnSecret) {
      servers.push({
        urls: this.turnUrls,
        username: this.turnUsername,
        credential: this.turnPassword,
      });
    } else if (this.turnUrls.length) {
      const expires = Math.floor(Date.now() / 1000) + TURN_HOURS * 3600;
      const username = `${expires}:${participantId}`;
      const credential = createHmac('sha1', this.turnSecret)
        .update(username)
        .digest('base64');
      servers.push({ urls: this.turnUrls, username, credential });
    }
    return servers;
  }

  /** 받지 못해도 직접 이어지는 사람들은 통화할 수 있게, 중계 없이 진행한다. */
  private async cloudflareServers(): Promise<IceServer[]> {
    for (let tries = 1; tries <= CLOUDFLARE_TRIES; tries++) {
      try {
        const response = await fetch(
          `${CLOUDFLARE_URL}/${encodeURIComponent(this.cloudflareKeyId)}/credentials/generate-ice-servers`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.cloudflareToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ ttl: TURN_HOURS * 3600 }),
            signal: AbortSignal.timeout(CLOUDFLARE_WAIT_MS),
          },
        );
        if (!response.ok) throw new Error(`응답 ${response.status}`);
        const { iceServers } = (await response.json()) as {
          iceServers: IceServer[];
        };
        if (!Array.isArray(iceServers)) throw new Error('알 수 없는 응답');
        return iceServers;
      } catch (error) {
        const reason = error instanceof Error ? error.message : '';
        this.logger.error(`중계 서버 정보를 받지 못했습니다. ${reason}`);
      }
    }
    return [];
  }
}
