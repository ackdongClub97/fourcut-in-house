export interface Room {
  code: string;
  status: string;
  frameId: number | null;
  joinedCount: number;
  expiredReason: 'NOT_STARTED' | 'HOST_LEFT' | 'RETENTION' | null;
}

/** 방에 들어갈 때 받은 값. 새로고침해도 남도록 브라우저에 저장한다. */
export interface Me {
  token: string;
  slotNo: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(
  method: string,
  path: string,
  token?: string,
  body?: object,
) {
  const response = await fetch(path, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });
  const result = (await response.json().catch(() => ({}))) as T & {
    message?: string;
  };
  if (!response.ok) {
    throw new ApiError(response.status, result.message ?? '요청에 실패했어요.');
  }
  return result;
}

const path = (code: string) => `/rooms/${encodeURIComponent(code)}`;

export const createRoom = () => call<Room & Me>('POST', '/rooms');
export const getRoom = (code: string) => call<Room>('GET', path(code));
export const joinRoom = (code: string) =>
  call<Room & Me>('POST', `${path(code)}/join`);
/** 입장을 마감하고 프레임 선택 단계로 넘어간다. 방장만 할 수 있다. */
export const closeEntry = (code: string, token: string) =>
  call<Room>('POST', `${path(code)}/select`, token);
/** 고르는 중인 프레임을 참가자에게도 보여 준다. 방장만 할 수 있다. */
export const chooseFrame = (code: string, token: string, frameId: number) =>
  call<Room>('PUT', `${path(code)}/frame`, token, { frameId });
/** 프레임을 확정하고 촬영을 시작한다. 방장만 할 수 있다. */
export const startShooting = (code: string, token: string, frameId: number) =>
  call<Room>('POST', `${path(code)}/start`, token, { frameId });
export const leaveRoom = (code: string, token: string) =>
  call<Room>('POST', `${path(code)}/leave`, token);
