import type { Socket } from 'socket.io-client';

const ASKS = 5;
const WAIT_MS = 2000;

export interface Clock {
  /** 한 번이라도 서버와 시계를 맞췄는지 */
  readonly synced: boolean;
  /** 서버 시각 (ms) */
  now: () => number;
}

/** 서버와 연결될 때마다 시계를 맞춘다. 끊겨 있는 동안에는 마지막으로 맞춘 값을 쓴다. */
export function syncedClock(socket: Socket): Clock {
  let offset: number | undefined;

  const sync = async () => {
    let best = Infinity;
    for (let i = 0; i < ASKS; i++) {
      try {
        const sent = performance.now();
        const server = (await socket
          .timeout(WAIT_MS)
          .emitWithAck('time:sync')) as number;
        const received = performance.now();
        // 왕복이 가장 짧은 응답이 가장 정확하다. 오가는 시간은 같다고 본다.
        if (received - sent < best) {
          best = received - sent;
          offset = server - (sent + received) / 2;
        }
      } catch {
        // 응답이 없으면 다음 번에 다시 묻는다.
      }
    }
  };
  socket.on('connect', () => void sync());

  return {
    get synced() {
      return offset !== undefined;
    },
    // 기기의 시계를 바꿔도 흔들리지 않는 performance.now를 쓴다.
    now: () => performance.now() + (offset ?? 0),
  };
}
