import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import type { Room } from './api';

interface Handlers {
  /** 방이 바뀌거나 다시 연결될 때마다 최신 상태를 받는다. */
  onRoom: (room: Room) => void;
  onConnect: () => void;
  /** 인터넷이 끊겼다. 자동으로 다시 연결한다. */
  onLost: () => void;
  /** 더는 이 방의 참가자가 아니다. 다시 연결하지 않는다. */
  onDenied: () => void;
}

const CHECK_MS = 2000;

/**
 * 다른 앱에 다녀온 사이 끊긴 연결은 브라우저가 한참 뒤에야 알아챈다.
 * 서버가 바로 대답하지 않으면 끊고 새로 연결한다.
 */
export async function checkConnection(socket: Socket) {
  if (!socket.connected) return;
  const { id } = socket;
  try {
    await socket.timeout(CHECK_MS).emitWithAck('time:sync');
  } catch {
    if (socket.id === id) socket.io.engine.close();
  }
}

/** 방의 실시간 알림을 받는다. */
export function connectRoom(code: string, token: string, handlers: Handlers) {
  const socket = io({ auth: { code, token } });
  socket.on('connect', handlers.onConnect);
  socket.on('room:state', handlers.onRoom);
  socket.on('disconnect', (reason) => {
    // 서버가 끊은 경우는 방이 만료됐거나 내가 나간 것이다.
    if (socket.active) handlers.onLost();
    else if (reason === 'io server disconnect') socket.close();
  });
  socket.on('connect_error', (error) => {
    if (error.message === 'UNAUTHORIZED') {
      handlers.onDenied();
      return;
    }
    handlers.onLost();
    // 서버가 거절한 연결은 Socket.IO가 다시 시도하지 않으므로 직접 시도한다.
    if (!socket.active) setTimeout(() => socket.connect(), 3000);
  });
  return socket;
}
