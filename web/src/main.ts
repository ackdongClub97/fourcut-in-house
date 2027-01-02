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
import { Call } from './call';
import { CameraError, openCamera } from './camera';
import { showFramePicker } from './frame-picker';
import { syncedClock } from './clock';
import type { Clock } from './clock';
import { FRAMES } from './frames';
import { checkConnection, connectRoom } from './live';
import { PickTimer } from './pick-timer';
import { Picking } from './picking';
import { Shooting, cellRatio } from './shooting';
import { prepareShutterSound } from './shot-effect';
import { Uploads } from './uploads';
import type { Socket } from 'socket.io-client';

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const message = $('message');
const detail = $('detail');
const stage = $('stage');
const error = $('error');
const countdown = $('countdown');
const tiles = $('call');
const shotCountdown = $('shot-countdown');
const myTile = $('my-tile');
const myVideo = $<HTMLVideoElement>('my-video');
const sound = $<HTMLButtonElement>('sound');
const mic = $<HTMLButtonElement>('mic');
const privacy = $('privacy');
const camera = $<HTMLButtonElement>('camera');
const primary = $<HTMLButtonElement>('primary');
const next = $<HTMLButtonElement>('next');
const leave = $<HTMLButtonElement>('leave');
const leaveDialog = $<HTMLDialogElement>('leave-dialog');
const closedDialog = $<HTMLDialogElement>('closed-dialog');

const code = new URLSearchParams(location.search).get('room');
/**
 * 초대 링크로 연 창은 방장과 다른 이름으로 저장한다.
 * 방장과 같은 브라우저에서 열어도 방장이 아니라 친구로 들어간다.
 */
const storageKey = (roomCode: string) =>
  new URLSearchParams(location.search).has('invite')
    ? `guest:${roomCode}`
    : `room:${roomCode}`;
const saveMe = (roomCode: string, { token, slotNo }: Me) =>
  localStorage.setItem(storageKey(roomCode), JSON.stringify({ token, slotNo }));
const loadMe = (roomCode: string) =>
  JSON.parse(localStorage.getItem(storageKey(roomCode)) ?? 'null') as Me | null;

const HOST_SLOT = 1;
/** 방장의 다른 창이 대답하기를 기다리는 시간 */
const HOST_REPLY_MS = 300;
const isPhone = matchMedia('(pointer: coarse)').matches;
/** 나갈 때 남은 사진을 올리며 기다리는 가장 긴 시간 */
const FLUSH_MS = 3000;
/** 다른 앱에서 돌아온 뒤 휴대폰이 카메라를 스스로 다시 켜기를 기다리는 시간 */
const WAKE_MS = 1000;
/** 돌아온 지 이보다 오래됐으면, 카메라가 꺼진 것은 다른 이유다. */
const JUST_BACK_MS = 3000;
/** 촬영을 시작한 뒤의 상태. 이때 방장이 나가면 서버가 방을 바로 만료시킨다. */
const CLOSED_BY_HOST = [
  'SHOOTING',
  'UPLOADING',
  'PICKING',
  'COMPOSING',
  'COMPLETED',
];

/** 고르는 화면과 완성 화면. 컷을 정하는 동안과 그 뒤를 같은 곳에 그린다. */
const PICKING = ['PICKING', 'COMPOSING', 'COMPLETED'];
/** 더 찍을 일이 없어 카메라를 끄고 목소리만 이어 가는 상태 */
const AFTER_SHOOTING = [
  'UPLOADING',
  'PICKING',
  'COMPOSING',
  'COMPLETED',
  'FAILED',
];

const STATUS_TEXT: Record<string, string> = {
  WAITING: '친구를 기다리고 있어요.',
  SELECTING: '방장이 프레임을 고르고 있어요.',
  SHOOTING: '촬영 중이에요.',
  PAUSED: '연결이 끊긴 친구를 기다리고 있어요.',
  UPLOADING: '촬영이 끝났어요!',
  PICKING: '마음에 드는 컷을 골라요.',
  COMPOSING: '네컷이 완성됐어요!',
  COMPLETED: '네컷이 완성됐어요!',
  CANCELLED: '촬영이 취소됐어요.',
  FAILED: '네컷을 만들지 못했어요.',
};
const EXPIRED_TEXT = {
  NOT_STARTED: '10분 동안 촬영을 시작하지 않아 방이 닫혔어요.',
  HOST_LEFT: '방장이 나가서 종료됐어요.',
  RETENTION: '보관 시간이 지나 방이 닫혔어요.',
};

/** 방장 자신에게 보이는 문구. 나가기를 누르지 않았어도 오래 끊기면 종료된다. */
const HOST_CLOSED = '방에서 나갔거나 연결이 오래 끊겨서 종료됐어요.';

const TIME_UP =
  '시간이 끝나면 모자란 컷은 저절로 채우고, 꾸민 그대로 완성돼요.';

const REPLACED =
  '다른 창에서 통화를 열었어요. 이 창에서 통화하려면 새로고침해 주세요.';
const UNSTABLE = '연결이 불안정해요. 다시 시도하고 있어요.';

const goHome = () => location.assign('/');

/** 친구에게 보내는 주소. 방장이 쓰는 주소와 달라야 한다. */
const inviteLink = (roomCode: string) =>
  `${location.origin}/?room=${encodeURIComponent(roomCode)}&invite=1`;

/** 방장 창은 같은 브라우저의 다른 창에 자기가 열려 있다고 대답한다. */
function answerAsHost(roomCode: string) {
  const channel = new BroadcastChannel(`host:${roomCode}`);
  channel.onmessage = ({ data }) => {
    if (data === 'anyone?') channel.postMessage('here');
  };
}

function isHostOpen(roomCode: string): Promise<boolean> {
  const channel = new BroadcastChannel(`host:${roomCode}`);
  return new Promise<boolean>((resolve) => {
    channel.onmessage = ({ data }) => data === 'here' && resolve(true);
    channel.postMessage('anyone?');
    setTimeout(() => resolve(false), HOST_REPLY_MS);
  }).finally(() => channel.close());
}

/**
 * 방장이 자기가 보낸 초대 링크를 눌러 돌아오면 친구가 아니라 방장으로 잇는다.
 * 컴퓨터에서 방장 창을 열어 둔 채 다른 창으로 열면 친구로 들어간다.
 */
async function returnAsHost(roomCode: string) {
  const isInvite = new URLSearchParams(location.search).has('invite');
  if (!isInvite || !localStorage.getItem(`room:${roomCode}`)) return;
  // 휴대폰은 혼자 쓰고, 뒤에 가려진 창도 살아 있을 때가 있어 창을 확인하지 않는다.
  if (!isPhone && (loadMe(roomCode) || (await isHostOpen(roomCode)))) return;
  history.replaceState(null, '', `/?room=${encodeURIComponent(roomCode)}`);
}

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
/** 이 화면으로 마지막에 돌아온 시각 */
let backAt = -Infinity;
let call: Call | undefined;
let clock: Clock | undefined;
let shooting: Shooting | undefined;
let uploads: Uploads | undefined;
/** 촬영이 끝나 사진과 영상을 보내기 시작했는지 */
let sending = false;
/** 확정한 컷. 아직 정하지 않았으면 undefined. */
let confirmedCuts: number[] | undefined;
let picking: Picking | undefined;
let pickTimer: PickTimer | undefined;
/** 방이 닫히거나 나가면 남은 전송을 멈춘다. */
const roomOpen = new AbortController();
let micOn = true;
/** 촬영이 끝나 목소리만 쓴다. */
let voiceOnly = false;
/** 오래 끊겨 있어 서버가 자리를 비웠다. */
let lostSeat = false;

/** 카메라와 마이크를 켜고 내 모습을 보여 준다. 이미 켜져 있으면 그대로 쓴다. */
function startCamera(): Promise<void> {
  if (myStream) return Promise.resolve();
  // 권한을 묻는 동안 다시 눌러도 카메라를 두 번 켜지 않는다.
  opening ??= showMyCamera().finally(() => (opening = undefined));
  return opening;
}

async function showMyCamera() {
  const stream = await openCamera(voiceOnly);
  myStream = stream;
  myVideo.srcObject = stream;
  myTile.hidden = false;
  camera.hidden = true;
  call?.setStream(stream);
  // 권한을 묻는 사이에 촬영이 끝났을 수 있다.
  if (voiceOnly) void stopVideo();
  for (const track of stream.getTracks()) {
    // 전화가 오거나 권한을 끄면 카메라가 멈춘다. 다시 켤 수 있게 한다.
    track.addEventListener('ended', () => {
      if (myStream !== stream) return;
      stopCamera();
      askCamera();
      error.textContent = voiceOnly
        ? '통화가 꺼졌어요. 다시 켜 주세요.'
        : '카메라가 꺼졌어요. 다시 켜 주세요.';
      // 돌아온 뒤에야 꺼졌다고 알려 주는 휴대폰도 있다.
      if (performance.now() - backAt < JUST_BACK_MS) void reopenCamera();
    });
  }
}

/** 버튼을 누르지 않아도 카메라를 다시 켠다. 켜지 못하면 버튼이 남는다. */
async function reopenCamera() {
  // 방 밖이거나, 나갔거나, 통화가 다른 창으로 옮겨 갔으면 켜지 않는다.
  if (!call || document.hidden) return;
  error.textContent = '';
  try {
    await startCamera();
  } catch (e) {
    if (!call) return;
    askCamera();
    error.textContent = e instanceof CameraError ? e.message : '';
  }
  // 권한을 묻는 사이에 방이 닫혔거나 다른 창으로 옮겨 갔다.
  if (!call) stopCamera();
}

/** 링크를 보내러 다른 앱에 다녀오면 휴대폰이 카메라와 화면을 멈춘다. 돌아왔을 때 되살린다. */
async function comeBack() {
  if (document.hidden || !call) return;
  backAt = performance.now();
  prepareShutterSound();
  if (live) void checkConnection(live);
  call.resume();
  const stream = myStream;
  if (stream) {
    void myVideo.play().catch(() => undefined);
    const stuck = () =>
      stream.getTracks().some((t) => t.muted || t.readyState === 'ended');
    if (stuck()) await new Promise((resolve) => setTimeout(resolve, WAKE_MS));
    if (document.hidden || myStream !== stream || !stuck()) return;
    stopCamera();
  }
  await reopenCamera();
}

function stopCamera() {
  const stream = myStream;
  myStream = undefined;
  stream?.getTracks().forEach((track) => track.stop());
  myVideo.srcObject = null;
  myTile.hidden = true;
  call?.setStream(undefined);
}

/** 마지막 영상까지 저장한 뒤 카메라만 끈다. 마이크는 그대로 둔다. */
async function stopVideo() {
  await shooting?.stop();
  const stream = myStream;
  const videos = stream?.getVideoTracks() ?? [];
  if (!stream || !videos.length) return;
  for (const track of videos) {
    track.stop();
    stream.removeTrack(track);
  }
  call?.setStream(stream);
}

function startCall(roomCode: string, me: Me, socket: Socket) {
  call?.close();
  call = new Call({
    socket,
    code: roomCode,
    token: me.token,
    slotNo: me.slotNo,
    tiles,
    onSoundBlocked: (blocked) => (sound.hidden = !blocked),
    onReplaced: () => {
      void shooting?.stop();
      endCall();
      stopCamera();
      camera.hidden = true;
      error.textContent = REPLACED;
    },
  });
  // 모두의 화면과 사진에서 같은 순서로 선다.
  myTile.style.order = `${me.slotNo}`;
  call.setMic(micOn);
  call.setStream(myStream);
  sound.onclick = () => call?.enableSound();
  mic.hidden = false;
  mic.onclick = () => {
    micOn = !micOn;
    call?.setMic(micOn);
    mic.textContent = micOn ? '마이크 끄기' : '마이크 켜기';
  };
}

function endCall() {
  call?.close();
  call = undefined;
  mic.hidden = true;
}

function askCamera() {
  camera.textContent = voiceOnly ? '통화 다시 켜기' : '카메라 켜기';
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
  if (!['SELECTING', ...PICKING].includes(room.status)) {
    stage.replaceChildren();
  }
  next.hidden = true;
  privacy.hidden = true;
  camera.hidden = true;
  leave.hidden = true;
  detail.textContent = '';

  if (expired) {
    roomOpen.abort();
    picking?.destroy();
    pickTimer?.stop();
    void shooting?.stop();
    endCall();
    stopCamera();
    if (leaveDialog.open) leaveDialog.close('stay');
    message.textContent = EXPIRED_TEXT[room.expiredReason ?? 'RETENTION'];
    if (room.expiredReason === 'HOST_LEFT' && me) {
      if (me.slotNo === HOST_SLOT) message.textContent = HOST_CLOSED;
      else if (!closedDialog.open) closedDialog.showModal();
    }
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
    if (lostSeat) {
      message.textContent = '오래 떨어져 있어 자리가 비었어요.';
      detail.textContent = '아직 들어올 수 있어요. 다시 입장해 주세요.';
    }
    onClick(primary, async () => {
      const joined = await withCamera(() => joinRoom(room.code)).catch(
        async (e: unknown) => {
          if (e instanceof CameraError) throw e;
          // 그사이 마감되거나 가득 찼을 수 있으니 화면을 지금 상태로 바꾼다.
          showRoom(await getRoom(room.code));
          throw e;
        },
      );
      lostSeat = false;
      saveMe(room.code, joined);
      showRoom(joined);
      listen(room.code, joined);
    });
    return;
  }

  const isPicking = PICKING.includes(room.status);
  tiles.classList.toggle('shooting', room.status === 'SHOOTING');
  voiceOnly = AFTER_SHOOTING.includes(room.status);
  tiles.classList.toggle('voice', voiceOnly);
  if (voiceOnly) {
    void stopVideo();
    void sendShots(room, me);
  }
  if (room.status === 'SHOOTING') showShooting(room, me);
  else void shooting?.stop();
  if (room.status === 'UPLOADING') {
    detail.textContent = '모두의 사진을 모으고 있어요.';
  }
  if (isPicking) showPicking(room, me);

  // 통화가 다른 창으로 옮겨 갔으면 이 창에서는 카메라를 켜지 않는다.
  if (!myStream && (call || !live)) askCamera();
  const canClose = me.slotNo === HOST_SLOT && room.status === 'WAITING';
  primary.hidden = !canClose;
  if (!primary.hidden) {
    primary.textContent = '초대 링크 복사';
    onClick(primary, async () => {
      await navigator.clipboard.writeText(inviteLink(room.code));
      detail.textContent = '링크를 복사했어요. 친구에게 보내 주세요.';
    });
  }
  if (room.status === 'SELECTING') showFrameStep(room, me);
  if (canClose) {
    const alone = room.joinedCount === 1;
    next.textContent = alone ? '사진 찍기' : '프레임 고르기';
    if (alone) {
      message.textContent = '친구를 초대하거나 혼자 찍을 수 있어요.';
      detail.textContent = '사진 찍기를 누르면 친구가 들어올 수 없어요.';
    } else {
      detail.textContent += '. 프레임을 고르기 시작하면 더 들어올 수 없어요.';
    }
    onClick(next, async () =>
      showResult(await closeEntry(room.code, me.token)),
    );
  }
  onClick(leave, () => leaveWithNotice(room.code, me));
}

/** 정해진 시각마다 저절로 찍는다. 방 상태를 여러 번 받아도 한 번만 시작한다. */
function showShooting(room: Room, me: Me) {
  message.textContent = '20초마다 저절로 찍어요.';
  detail.textContent = '화면에 보이는 만큼 네컷에 들어가요.';
  tiles.style.setProperty('--people', `${room.joinedCount}`);
  tiles.style.setProperty('--cell', cellRatio(room.joinedCount));
  // 통화가 없으면 아직 연결 전이거나, 다른 창에서 찍고 있는 것이다.
  if (shooting || !call || !clock || !room.shotTimes) return;
  const socket = live;
  const sender = new Uploads(room.code, me.token, roomOpen.signal);
  uploads = sender;
  shooting = new Shooting({
    times: room.shotTimes.map((time) => Date.parse(time)),
    clock,
    video: myVideo,
    tiles,
    countdown: shotCountdown,
    // 끊겨 있으면 다시 연결된 뒤에 전달된다.
    onCaptured: (cutNo, capturedAt) =>
      socket?.emit('cut:captured', { cutNo, capturedAt }),
    onPhoto: (cutNo, photo) => sender.add(cutNo, photo),
  });
}

/**
 * 찍은 사진과 영상을 모두 올리고 서버에 알린다. 새로고침했으면 이미 올린 것까지만 쓴다.
 * 영상은 카메라를 끈 뒤 고르는 동안 올리고, 4컷이 정해지면 고른 컷만 보낸다.
 */
async function sendShots(room: Room, me: Me) {
  if (room.status !== 'PICKING') confirmedCuts = room.pick?.cutNos;
  if (sending || room.status === 'COMPLETED') return;
  sending = true;
  await shooting?.stop();
  uploads ??= new Uploads(room.code, me.token, roomOpen.signal);
  await uploads.finish();
  const clips = shooting?.shots.map(({ clip }) => clip) ?? [];
  await uploads.sendClips(
    clips,
    (cutNo) => confirmedCuts?.includes(cutNo) ?? true,
  );
}

/** 모두 같은 화면을 보며 이야기하고, 방장만 고른다. 확정하면 완성될 네컷을 보여 준다. */
function showPicking(room: Room, me: Me) {
  const isHost = me.slotNo === HOST_SLOT;
  const confirmed = room.status !== 'PICKING';
  if (confirmed) {
    const notice =
      room.joinedCount === 1
        ? '나가면 다시 받을 수 없으니 먼저 저장해 주세요.'
        : isHost
          ? '나가면 방이 닫혀요. 친구도 저장했는지 확인해 주세요.'
          : '방장이 나가면 방이 닫혀요. 먼저 저장해 주세요.';
    detail.textContent = notice;
  } else if (room.joinedCount === 1) {
    detail.textContent = `고른 순서대로 네컷에 들어가요. ${TIME_UP}`;
  } else {
    detail.textContent = isHost
      ? `친구와 이야기하며 골라 주세요. ${TIME_UP}`
      : '방장과 이야기하며 골라요. 누르는 것은 방장만 할 수 있어요.';
  }
  if (confirmed) {
    pickTimer?.stop();
    stage.inert = false;
  } else if (clock && room.pickUntil) {
    pickTimer ??= new PickTimer({
      until: Date.parse(room.pickUntil),
      clock,
      countdown,
      // 서버가 확정하는 동안 화면과 결과가 달라지지 않게, 더 고르지 못하게 한다.
      onEnd: () => (stage.inert = true),
    });
  }
  picking ??= new Picking({
    root: stage,
    code: room.code,
    token: me.token,
    isHost,
    frameId: room.frameId,
    signal: roomOpen.signal,
    onError: (e) => {
      error.textContent =
        e instanceof ApiError ? e.message : '인터넷 연결을 확인해 주세요.';
    },
  });
  const video =
    room.status === 'COMPOSING' ? 'idle' : room.videoReady ? 'ready' : 'failed';
  picking.show(room.pick, confirmed ? video : undefined).catch((e: unknown) => {
    if (!roomOpen.signal.aborted) console.error(e);
  });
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
  const closesRoom = isHost && CLOSED_BY_HOST.includes(room.status);
  if (closesRoom && !(await confirmLeave(room.status === 'SHOOTING'))) return;

  const left = await leaveRoom(roomCode, me.token);
  // 방이 아직 열려 있으면 방장은 링크로 다시 돌아올 수 있어야 한다.
  if (!isHost || left.status === 'EXPIRED') {
    localStorage.removeItem(storageKey(roomCode));
  }
  await shooting?.stop();
  // 방이 닫혔으면 더 올릴 곳이 없다.
  if (left.status !== 'EXPIRED') await uploads?.flush(FLUSH_MS);
  roomOpen.abort();
  await call?.leave();
  goHome();
}

/** 나가기를 고르면 true. 계속 있기, Esc, 뒤로 가기는 모두 false. */
function confirmLeave(shootingNow: boolean): Promise<boolean> {
  $('leave-title').textContent = shootingNow
    ? '촬영을 중단하고 나갈까요?'
    : '방에서 나갈까요?';
  $('leave-text').textContent = shootingNow
    ? '나가면 촬영이 바로 멈추고 찍은 사진도 지워져요. 링크도 다시 쓸 수 없어요.'
    : '나가면 방이 바로 닫혀서 친구들도 사진과 영상을 받을 수 없어요.';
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
  if (me.slotNo === HOST_SLOT && !live) answerAsHost(roomCode);
  live?.close();
  live = connectRoom(roomCode, me.token, {
    onRoom: showRoom,
    onConnect: () => {
      // 카메라 안내처럼 다른 문구는 지우지 않는다.
      if (error.textContent === UNSTABLE) error.textContent = '';
    },
    onLost: () => (error.textContent = UNSTABLE),
    onDenied: () => {
      endCall();
      lostSeat = true;
      localStorage.removeItem(storageKey(roomCode));
      void openRoom(roomCode);
    },
  });
  clock = syncedClock(live);
  startCall(roomCode, me, live);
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

document.addEventListener('visibilitychange', comeBack);
document.addEventListener('click', prepareShutterSound);
if (code) void returnAsHost(code).then(() => openRoom(code));
else showHome();
