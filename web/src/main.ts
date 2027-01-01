import {
  ApiError,
  chooseFrame,
  closeEntry,
  createRoom,
  getRoom,
  joinRoom,
  leaveRoom,
  startShooting,
} from './api';
import type { Me, Room } from './api';
import { CameraError, openCamera } from './camera';
import { showFramePicker } from './frame-picker';
import { FRAMES } from './frames';
import { connectRoom } from './live';

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const message = $('message');
const detail = $('detail');
const stage = $('stage');
const error = $('error');
const myVideo = $<HTMLVideoElement>('my-video');
const privacy = $('privacy');
const camera = $<HTMLButtonElement>('camera');
const primary = $<HTMLButtonElement>('primary');
const next = $<HTMLButtonElement>('next');
const leave = $<HTMLButtonElement>('leave');
const leaveDialog = $<HTMLDialogElement>('leave-dialog');

const code = new URLSearchParams(location.search).get('room');
const storageKey = (roomCode: string) => `room:${roomCode}`;
const saveMe = (roomCode: string, { token, slotNo }: Me) =>
  localStorage.setItem(storageKey(roomCode), JSON.stringify({ token, slotNo }));
const loadMe = (roomCode: string) =>
  JSON.parse(localStorage.getItem(storageKey(roomCode)) ?? 'null') as Me | null;

const HOST_SLOT = 1;
/** 촬영이 끝난 상태. 이때 방장이 나가면 서버가 방을 바로 만료시킨다. */
const AFTER_SHOOTING = ['UPLOADING', 'COMPOSING', 'COMPLETED'];

const STATUS_TEXT: Record<string, string> = {
  WAITING: '친구를 기다리고 있어요.',
  SELECTING: '방장이 프레임을 고르고 있어요.',
  SHOOTING: '촬영 중이에요.',
  PAUSED: '연결이 끊긴 친구를 기다리고 있어요.',
  UPLOADING: '사진과 영상을 올리고 있어요.',
  COMPOSING: '네컷을 만들고 있어요.',
  COMPLETED: '네컷이 완성됐어요!',
  CANCELLED: '촬영이 취소됐어요.',
  FAILED: '네컷을 만들지 못했어요.',
};
const EXPIRED_TEXT = {
  NOT_STARTED: '10분 동안 촬영을 시작하지 않아 방이 닫혔어요.',
  HOST_LEFT: '방장이 나가서 방이 닫혔어요.',
  RETENTION: '보관 시간이 지나 방이 닫혔어요.',
};

const UNSTABLE = '연결이 불안정해요. 다시 시도하고 있어요.';

const goHome = () => location.assign('/');

/** 버튼이 하는 일을 정하고, 처리 중에는 다시 누르지 못하게 한다. */
function onClick(button: HTMLButtonElement, work: () => Promise<void> | void) {
  button.hidden = false;
  button.onclick = async () => {
    button.disabled = true;
    error.textContent = '';
    try {
      await work();
    } catch (e) {
      error.textContent =
        e instanceof ApiError || e instanceof CameraError
          ? e.message
          : '인터넷 연결을 확인해 주세요.';
    } finally {
      button.disabled = false;
    }
  };
}

let myStream: MediaStream | undefined;
let opening: Promise<void> | undefined;

/** 카메라와 마이크를 켜고 내 모습을 보여 준다. 이미 켜져 있으면 그대로 쓴다. */
function startCamera(): Promise<void> {
  if (myStream) return Promise.resolve();
  // 권한을 묻는 동안 다시 눌러도 카메라를 두 번 켜지 않는다.
  opening ??= showMyCamera().finally(() => (opening = undefined));
  return opening;
}

async function showMyCamera() {
  const stream = await openCamera();
  myStream = stream;
  myVideo.srcObject = stream;
  myVideo.hidden = false;
  camera.hidden = true;
  for (const track of stream.getTracks()) {
    // 전화가 오거나 권한을 끄면 카메라가 멈춘다. 다시 켤 수 있게 한다.
    track.addEventListener('ended', () => {
      if (myStream !== stream) return;
      stopCamera();
      askCamera();
      error.textContent = '카메라가 꺼졌어요. 다시 켜 주세요.';
    });
  }
}

function stopCamera() {
  const stream = myStream;
  myStream = undefined;
  stream?.getTracks().forEach((track) => track.stop());
  myVideo.srcObject = null;
  myVideo.hidden = true;
}

function askCamera() {
  onClick(camera, startCamera);
}

/** 카메라를 켠 뒤에 방을 만들거나 입장한다. 허용하지 않은 사람이 자리를 차지하지 않는다. */
async function withCamera<T>(enter: () => Promise<T>): Promise<T> {
  await startCamera();
  try {
    return await enter();
  } catch (e) {
    stopCamera();
    throw e;
  }
}

function showHome() {
  privacy.hidden = false;
  message.textContent = '멀리 있는 친구와 함께 네컷을 찍어요.';
  primary.textContent = '방 만들기';
  onClick(primary, async () => {
    const room = await withCamera(createRoom);
    saveMe(room.code, room);
    // 페이지를 새로 열면 카메라가 꺼지므로 주소만 바꾼다.
    history.replaceState(null, '', `/?room=${room.code}`);
    showRoom(room);
    listen(room.code, room);
  });
}

function showRoom(room: Room) {
  const expired = room.status === 'EXPIRED';
  const me = loadMe(room.code);
  if (room.status !== 'SELECTING') stage.replaceChildren();
  next.hidden = true;
  privacy.hidden = true;
  camera.hidden = true;
  leave.hidden = true;
  detail.textContent = '';

  if (expired) {
    stopCamera();
    if (leaveDialog.open) leaveDialog.close('stay');
    message.textContent = EXPIRED_TEXT[room.expiredReason ?? 'RETENTION'];
    primary.textContent = '처음으로';
    onClick(primary, goHome);
    return;
  }

  // 초대 링크는 한 번만 쓴다. 참가자가 아니면 입장을 마감한 뒤에는 들어올 수 없다.
  if (!me && room.status !== 'WAITING') {
    message.textContent = ['SELECTING', 'SHOOTING', 'PAUSED'].includes(
      room.status,
    )
      ? '입장이 마감돼 들어갈 수 없어요.'
      : '촬영이 끝나 만료된 링크예요.';
    primary.textContent = '처음으로';
    onClick(primary, goHome);
    return;
  }

  message.textContent = STATUS_TEXT[room.status] ?? '';
  detail.textContent = `${room.joinedCount}명 참여 중`;

  if (!me) {
    privacy.hidden = false;
    primary.textContent = '카메라 켜고 입장하기';
    onClick(primary, async () => {
      const joined = await withCamera(() => joinRoom(room.code)).catch(
        async (e: unknown) => {
          if (e instanceof CameraError) throw e;
          // 그사이 마감되거나 가득 찼을 수 있으니 화면을 지금 상태로 바꾼다.
          showRoom(await getRoom(room.code));
          throw e;
        },
      );
      saveMe(room.code, joined);
      showRoom(joined);
      listen(room.code, joined);
    });
    return;
  }

  if (!myStream) askCamera();
  primary.hidden = room.status !== 'WAITING';
  if (!primary.hidden) {
    primary.textContent = '초대 링크 복사';
    onClick(primary, async () => {
      await navigator.clipboard.writeText(location.href);
      detail.textContent = '링크를 복사했어요. 친구에게 보내 주세요.';
    });
  }
  const canClose =
    me.slotNo === HOST_SLOT &&
    room.status === 'WAITING' &&
    room.joinedCount >= 2;
  if (room.status === 'SELECTING') showFrameStep(room, me);
  if (canClose) {
    next.textContent = '입장 마감하고 프레임 고르기';
    onClick(next, async () =>
      showResult(await closeEntry(room.code, me.token)),
    );
  }
  onClick(leave, () => leaveWithNotice(room.code, me));
}

/** 모두 같은 화면을 보고, 방장만 고르고 시작할 수 있다. */
function showFrameStep(room: Room, me: Me) {
  let frameId = room.frameId ?? FRAMES[0].id;
  if (me.slotNo !== HOST_SLOT) {
    showFramePicker(stage, frameId);
    return;
  }
  message.textContent = '프레임을 골라 주세요.';
  detail.textContent = '촬영을 시작하면 프레임을 바꿀 수 없어요.';
  showFramePicker(stage, frameId, (id) => {
    frameId = id;
    // 친구에게 보여 주는 용도라 실패해도 계속 고를 수 있다. 확정할 때 다시 보낸다.
    chooseFrame(room.code, me.token, id).catch(() => {
      error.textContent = '고른 프레임을 친구에게 보여 주지 못했어요.';
    });
  });
  primary.textContent = '이 프레임으로 촬영 시작';
  onClick(primary, async () =>
    showResult(await startShooting(room.code, me.token, frameId)),
  );
}

async function leaveWithNotice(roomCode: string, me: Me) {
  const isHost = me.slotNo === HOST_SLOT;
  // 화면에 보이는 상태가 늦을 수 있어, 누른 순간의 상태를 다시 확인한다.
  const room = await getRoom(roomCode);
  if (room.status === 'EXPIRED') return showRoom(room);
  const closesRoom = isHost && AFTER_SHOOTING.includes(room.status);
  if (closesRoom && !(await confirmLeave())) return;

  const left = await leaveRoom(roomCode, me.token);
  // 방이 아직 열려 있으면 방장은 링크로 다시 돌아올 수 있어야 한다.
  if (!isHost || left.status === 'EXPIRED') {
    localStorage.removeItem(storageKey(roomCode));
  }
  goHome();
}

/** 나가기를 고르면 true. 계속 있기, Esc, 뒤로 가기는 모두 false. */
function confirmLeave(): Promise<boolean> {
  return new Promise((resolve) => {
    leaveDialog.returnValue = 'stay';
    leaveDialog.addEventListener(
      'close',
      () => resolve(leaveDialog.returnValue === 'leave'),
      { once: true },
    );
    leaveDialog.showModal();
  });
}

let live: ReturnType<typeof connectRoom> | undefined;

/** 연결돼 있으면 같은 내용이 실시간 알림으로 오므로, 늦게 온 응답이 최신 화면을 덮지 않게 한다. */
function showResult(room: Room) {
  if (!live?.connected) showRoom(room);
}

/** 참가자는 방이 바뀔 때마다 서버가 보내는 상태로 화면을 바꾼다. */
function listen(roomCode: string, me: Me) {
  live?.close();
  live = connectRoom(roomCode, me.token, {
    onRoom: showRoom,
    onConnect: () => {
      // 카메라 안내처럼 다른 문구는 지우지 않는다.
      if (error.textContent === UNSTABLE) error.textContent = '';
    },
    onLost: () => (error.textContent = UNSTABLE),
    onDenied: () => {
      localStorage.removeItem(storageKey(roomCode));
      void openRoom(roomCode);
    },
  });
}

/** 링크를 열었을 때. 아직 입장하지 않은 사람에게는 지금 상태만 한 번 보여 준다. */
async function openRoom(roomCode: string) {
  for (;;) {
    try {
      const room = await getRoom(roomCode);
      error.textContent = '';
      showRoom(room);
      const me = loadMe(roomCode);
      if (me && room.status !== 'EXPIRED') {
        listen(roomCode, me);
        // 새로고침한 참가자다. 실패하면 카메라 켜기 버튼이 남아 있다.
        await startCamera().catch((e: unknown) => {
          error.textContent = e instanceof CameraError ? e.message : '';
        });
      }
      return;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        message.textContent = e.message;
        primary.textContent = '처음으로';
        onClick(primary, goHome);
        return;
      }
      error.textContent = UNSTABLE;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

if (code) void openRoom(code);
else showHome();
