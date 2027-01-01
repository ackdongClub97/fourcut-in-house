/** 방의 상태가 바뀌었다. 내용은 받는 쪽이 DB에서 최신 값을 다시 읽는다. */
export const ROOM_CHANGED = 'room.changed';
/** 참가자가 나가기를 눌렀다. 통화와 실시간 연결을 끊는다. */
export const PARTICIPANT_REMOVED = 'participant.removed';
