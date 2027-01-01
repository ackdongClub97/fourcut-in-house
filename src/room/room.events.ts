/** 방의 상태가 바뀌었다. 내용은 받는 쪽이 DB에서 최신 값을 다시 읽는다. */
export const ROOM_CHANGED = 'room.changed';
/** 참가자가 자리를 비우고 나갔다. 토큰도 더는 쓸 수 없다. */
export const PARTICIPANT_REMOVED = 'participant.removed';
