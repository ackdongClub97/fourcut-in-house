import { Injectable } from '@nestjs/common';

export interface Caller {
  code: string;
  participantId: number;
  slotNo: number;
  /** 페이지를 열 때마다 새로 정해지는 통화 번호. 서버와 다시 연결돼도 바뀌지 않는다. */
  callId: string;
  socketId: string;
  /** 카메라와 마이크가 켜져 있는지 */
  ready: boolean;
}

/** 지금 접속해 통화하는 사람들. 서버가 1대이므로 메모리에 둔다. */
@Injectable()
export class CallPresence {
  private readonly callers = new Map<number, Caller>();

  set(caller: Caller) {
    this.callers.set(caller.participantId, caller);
  }

  get(participantId: number) {
    return this.callers.get(participantId);
  }

  remove(participantId: number) {
    this.callers.delete(participantId);
  }

  inRoom(code: string) {
    return [...this.callers.values()].filter((caller) => caller.code === code);
  }

  /** 접속해 있지만 카메라를 켜지 않은 사람이 있는지. 끊긴 사람은 세지 않는다. */
  hasUnready(code: string) {
    return this.inRoom(code).some((caller) => !caller.ready);
  }
}
