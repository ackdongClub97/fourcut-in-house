import { io } from 'socket.io-client';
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
