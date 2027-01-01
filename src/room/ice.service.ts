import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

const TURN_HOURS = 3;
const list = (value: string) => value.split(',').filter(Boolean);

/** 휴대폰끼리 서로를 찾을 때 쓰는 서버 주소. 설정이 없으면 같은 네트워크 안에서만 연결된다. */
@Injectable()
export class IceService {
  private readonly stunUrls: string[];
  private readonly turnUrls: string[];
  private readonly turnSecret: string;

  constructor(@Inject(ConfigService) config: ConfigService) {
    this.stunUrls = list(config.get('STUN_URLS', ''));
    this.turnUrls = list(config.get('TURN_URLS', ''));
    this.turnSecret = this.turnUrls.length
      ? config.getOrThrow<string>('TURN_SECRET')
      : '';
  }

  /** TURN 비밀번호는 정해진 시간이 지나면 쓸 수 없다. coturn의 use-auth-secret 방식이다. */
  serversFor(participantId: number): IceServer[] {
    const servers: IceServer[] = [];
    if (this.stunUrls.length) servers.push({ urls: this.stunUrls });
    if (this.turnUrls.length) {
      const expires = Math.floor(Date.now() / 1000) + TURN_HOURS * 3600;
      const username = `${expires}:${participantId}`;
      const credential = createHmac('sha1', this.turnSecret)
        .update(username)
        .digest('base64');
      servers.push({ urls: this.turnUrls, username, credential });
    }
    return servers;
  }
}
