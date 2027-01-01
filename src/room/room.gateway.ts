import { HttpException, Inject, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { DefaultEventsMap, Server, Socket } from 'socket.io';
import { CallPresence } from './call-presence.js';
import { PARTICIPANT_REMOVED, ROOM_CHANGED } from './room.events.js';
import { RoomService } from './room.service.js';
import { ShootingService } from './shooting.service.js';

interface SocketData {
  code: string;
  participantId: number;
  slotNo: number;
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
 * 통화는 참가자끼리 직접 연결하며, 서버는 연결에 필요한 정보만 전달한다.
 */
// 기본 설정은 끊김을 아는 데 최대 45초가 걸려, 10초 안에 알도록 줄인다.
@WebSocketGateway({
  pingInterval: 5_000,
  pingTimeout: 5_000,
  maxHttpBufferSize: 100_000,
})
export class RoomGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(RoomGateway.name);
  /** 방마다 마지막으로 예약한 알림. 순서대로 보내기 위해 쓴다. */
  private readonly queues = new Map<string, Promise<void>>();

  @WebSocketServer()
  private readonly server: RoomServer;

  constructor(
    @Inject(RoomService) private readonly rooms: RoomService,
    @Inject(CallPresence) private readonly calls: CallPresence,
    @Inject(ShootingService) private readonly shooting: ShootingService,
  ) {}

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
    const me = await this.rooms.findParticipant(
      typeof code === 'string' ? code : '',
      typeof token === 'string' ? token : '',
    );
    socket.data = {
      code: code as string,
      participantId: me.id,
      slotNo: me.slotNo,
    };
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

  @SubscribeMessage('time:sync')
  syncTime() {
    return this.shooting.now();
  }

  @SubscribeMessage('cut:captured')
  recordShot(
    @ConnectedSocket() socket: RoomSocket,
    @MessageBody() body: { cutNo?: unknown; capturedAt?: unknown } | undefined,
  ) {
    return this.shooting.record(
      socket.data.participantId,
      body?.cutNo,
      body?.capturedAt,
    );
  }

  /** 통화에 들어오거나, 카메라를 켜고 끌 때 부른다. 같은 사람이 다시 열면 새 통화로 바뀐다. */
  @SubscribeMessage('call:join')
  joinCall(
    @ConnectedSocket() socket: RoomSocket,
    @MessageBody() body: { callId?: unknown; ready?: unknown } | undefined,
  ) {
    const callId = body?.callId;
    if (typeof callId !== 'string' || !/^[\w-]{1,64}$/.test(callId)) return;
    const { code, participantId, slotNo } = socket.data;
    const taken = this.calls
      .inRoom(code)
      .some((c) => c.callId === callId && c.participantId !== participantId);
    if (taken) return;
    this.calls.set({
      code,
      participantId,
      slotNo,
      callId,
      socketId: socket.id,
      ready: body?.ready === true,
    });
    this.announceCallers(code);
  }

  /** 나가기를 눌렀다. 끊긴 것과 달리 친구 화면에서 바로 사라진다. */
  @SubscribeMessage('call:leave')
  leaveCall(@ConnectedSocket() socket: RoomSocket) {
    if (this.isCurrent(socket)) this.endCall(socket.data.participantId);
    return true;
  }

  /** 통화 연결 정보를 같은 방의 상대에게만 전달한다. 내용은 서버가 쓰지 않는다. */
  @SubscribeMessage('rtc:signal')
  relaySignal(
    @ConnectedSocket() socket: RoomSocket,
    @MessageBody() body: { to?: unknown; data?: unknown } | undefined,
  ) {
    if (!this.isCurrent(socket)) return;
    const { code, participantId } = socket.data;
    const target = this.calls.inRoom(code).find((c) => c.callId === body?.to);
    if (!target) return;
    this.server.to(target.socketId).emit('rtc:signal', {
      from: this.calls.get(participantId)?.callId,
      data: body?.data,
    });
  }

  /** 연결이 끊긴 사람. 통화는 서버를 거치지 않으므로 친구 화면에서 바로 없애지 않는다. */
  handleDisconnect(socket: RoomSocket) {
    if (!this.isCurrent(socket)) return;
    this.calls.remove(socket.data.participantId);
    this.announceCallers(socket.data.code);
  }

  /** 다른 탭이나 새로고침으로 바뀐 옛 연결이 아닌지 확인한다. */
  private isCurrent(socket: RoomSocket) {
    return this.calls.get(socket.data.participantId)?.socketId === socket.id;
  }

  private announceCallers(code: string) {
    const callers = this.calls
      .inRoom(code)
      .map(({ callId, slotNo, socketId, ready }) => ({
        callId,
        slotNo,
        socketId,
        ready,
      }));
    this.server.to(roomChannel(code)).emit('call:peers', callers);
  }

  private endCall(participantId: number) {
    const caller = this.calls.get(participantId);
    if (!caller) return;
    this.calls.remove(participantId);
    this.server.to(roomChannel(caller.code)).emit('call:left', caller.callId);
    this.announceCallers(caller.code);
  }

  @OnEvent(PARTICIPANT_REMOVED)
  disconnectParticipant(participantId: number) {
    this.endCall(participantId);
    this.server.in(participantChannel(participantId)).disconnectSockets();
  }
}
