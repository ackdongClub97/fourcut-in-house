import { HttpException, Inject, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  OnGatewayConnection,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { DefaultEventsMap, Server, Socket } from 'socket.io';
import { PARTICIPANT_REMOVED, ROOM_CHANGED } from './room.events.js';
import { RoomService } from './room.service.js';

interface SocketData {
  code: string;
  participantId: number;
}
type RoomServer = Server<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  SocketData
>;
type RoomSocket = Socket<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  SocketData
>;

const roomChannel = (code: string) => `room:${code}`;
const participantChannel = (id: number) => `participant:${id}`;

/**
 * 방의 최신 상태를 참가자 모두에게 바로 알린다.
 * 상태를 바꾸는 일은 HTTP API가 하고, 여기서는 알리기만 한다.
 */
// 기본 설정은 끊김을 아는 데 최대 45초가 걸려, 10초 안에 알도록 줄인다.
@WebSocketGateway({ pingInterval: 5_000, pingTimeout: 5_000 })
export class RoomGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(RoomGateway.name);
  /** 방마다 마지막으로 예약한 알림. 순서대로 보내기 위해 쓴다. */
  private readonly queues = new Map<string, Promise<void>>();

  @WebSocketServer()
  private readonly server: RoomServer;

  constructor(@Inject(RoomService) private readonly rooms: RoomService) {}

  /** 연결이 맺어지기 전에 검사해, 참가자가 아니면 아무것도 받지 못하게 한다. */
  afterInit(server: RoomServer) {
    server.use((socket, next) => {
      this.authenticate(socket).then(
        () => next(),
        (error: unknown) => {
          if (error instanceof HttpException) {
            next(new Error('UNAUTHORIZED'));
            return;
          }
          this.logger.error('연결을 확인하지 못했습니다.', error);
          next(new Error('SERVER_ERROR'));
        },
      );
    });
  }

  private async authenticate(socket: RoomSocket) {
    const { code, token } = socket.handshake.auth as Record<string, unknown>;
    const participantId = await this.rooms.findParticipantId(
      typeof code === 'string' ? code : '',
      typeof token === 'string' ? token : '',
    );
    socket.data = { code: code as string, participantId };
  }

  /** 처음 연결하거나 다시 연결하면, 놓친 것이 없도록 지금 상태를 보낸다. */
  async handleConnection(socket: RoomSocket) {
    const { code, participantId } = socket.data;
    await socket.join([roomChannel(code), participantChannel(participantId)]);
    await this.publish(code);
  }

  /**
   * 같은 방의 알림은 앞의 것이 끝난 뒤에 상태를 읽고 보낸다.
   * 동시에 읽으면 옛 상태가 나중에 도착해 최신 상태를 덮을 수 있다.
   */
  @OnEvent(ROOM_CHANGED)
  publish(code: string): Promise<void> {
    const previous = this.queues.get(code) ?? Promise.resolve();
    const current = previous.then(() => this.send(code));
    this.queues.set(code, current);
    return current.finally(() => {
      if (this.queues.get(code) === current) this.queues.delete(code);
    });
  }

  private async send(code: string) {
    try {
      const room = await this.rooms.get(code);
      const channel = this.server.in(roomChannel(code));
      channel.emit('room:state', room);
      if (room.status === 'EXPIRED') channel.disconnectSockets();
    } catch (error) {
      this.logger.error(`방 ${code}의 상태를 알리지 못했습니다.`, error);
    }
  }

  @OnEvent(PARTICIPANT_REMOVED)
  disconnectParticipant(participantId: number) {
    this.server.in(participantChannel(participantId)).disconnectSockets();
  }
}
