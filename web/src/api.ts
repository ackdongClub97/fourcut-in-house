import type { FilterId } from './filters';

/** 방장이 고른 내용. 서버의 src/room/pick.ts와 같다. */
export interface Pick {
  step: 'cuts' | 'decorate';
  cutNos: number[];
  filter: FilterId;
  background:
    | { type: 'original' }
    | { type: 'color'; color: string }
    | { type: 'photo'; id: string };
}

export interface Room {
  code: string;
  status: string;
  frameId: number | null;
  joinedCount: number;
  /** 촬영을 시작하면 정해지는 8번의 시각 */
  shotTimes: string[] | null;
  pick: Pick | null;
  /** 고르기와 꾸미기를 마쳐야 하는 시각 */
  pickUntil: string | null;
  /** COMPLETED인데 false면 영상을 만들지 못한 것이다. */
  videoReady: boolean;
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

async function send(
  method: string,
  path: string,
  token?: string,
  body?: object,
) {
  const isFile = body instanceof Blob;
  const response = await fetch(path, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && {
        'Content-Type': isFile
          ? body.type || 'application/octet-stream'
          : 'application/json',
      }),
    },
    body: isFile ? body : body && JSON.stringify(body),
  });
  if (!response.ok) {
    const { message } = (await response.json().catch(() => ({}))) as {
      message?: string;
    };
    throw new ApiError(response.status, message ?? '요청에 실패했어요.');
  }
  return response;
}

const call = async <T>(...args: Parameters<typeof send>) =>
  (await (await send(...args)).json()) as T;
/** 답에 내용이 없는 요청 */
const tell = async (...args: Parameters<typeof send>) => {
  await send(...args);
};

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
/** 친구와 직접 연결할 때 쓰는 서버 주소를 받는다. */
export const getIceServers = (code: string, token: string) =>
  call<{ iceServers: RTCIceServer[] }>('GET', `${path(code)}/ice`, token);
export const leaveRoom = (code: string, token: string) =>
  call<Room>('POST', `${path(code)}/leave`, token);

/** 찍은 사진을 올린다. 찍는 동안에도 올릴 수 있다. */
export const uploadPhoto = (
  code: string,
  token: string,
  cutNo: number,
  photo: Blob,
) => tell('PUT', `${path(code)}/cuts/${cutNo}/photo`, token, photo);
export const finishUploading = (code: string, token: string) =>
  tell('POST', `${path(code)}/uploaded`, token);

/** 찍은 영상을 올린다. 고르는 동안 미리 올려 기다리는 시간을 줄인다. */
export const uploadClip = (
  code: string,
  token: string,
  cutNo: number,
  clip: Blob,
) => tell('PUT', `${path(code)}/cuts/${cutNo}/clip`, token, clip);
export const finishClips = (code: string, token: string) =>
  tell('POST', `${path(code)}/clips-uploaded`, token);
/** 영상을 만들어 달라고 한다. 다 되면 방 상태로 알려 준다. */
export const requestVideo = (code: string, token: string) =>
  tell('POST', `${path(code)}/video`, token);
/** 완성된 네컷 영상 */
export const getVideo = async (code: string, token: string) =>
  (await send('GET', `${path(code)}/video`, token)).blob();

/** 자리 순서와, 누가 어느 컷을 찍었는지 */
export const getCuts = (code: string, token: string) =>
  call<{ slots: number[]; photos: { slotNo: number; cutNo: number }[] }>(
    'GET',
    `${path(code)}/cuts`,
    token,
  );
export const getPhoto = async (
  code: string,
  token: string,
  cutNo: number,
  slotNo: number,
) =>
  (
    await send('GET', `${path(code)}/cuts/${cutNo}/photos/${slotNo}`, token)
  ).blob();

/** 고르는 중인 내용을 친구에게 보여 준다. 방장만 할 수 있다. */
export const previewPick = (code: string, token: string, pick: Pick) =>
  tell('PUT', `${path(code)}/pick`, token, pick);
/** 4컷과 꾸미기를 확정한다. 되돌릴 수 없다. */
export const confirmPick = (code: string, token: string, pick: Pick) =>
  call<Room>('POST', `${path(code)}/pick`, token, pick);
export const uploadBackground = (code: string, token: string, photo: Blob) =>
  call<{ id: string }>('PUT', `${path(code)}/background`, token, photo);
export const getBackground = async (code: string, token: string, id: string) =>
  (await send('GET', `${path(code)}/background/${id}`, token)).blob();
