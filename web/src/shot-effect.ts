const FLASH_MS = 300;
/** 깜빡인 뒤 찍힌 컷을 보여 주는 시간 */
const SHOW_MS = 1000;

/** 화면에 보이는 대로, 거울 방향으로 한 장면을 그린다. 아직 나오는 화면이 없으면 undefined. */
export function mirrorOf(video: HTMLVideoElement) {
  if (video.readyState < video.HAVE_CURRENT_DATA || !video.videoWidth) return;
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d')!;
  ctx.translate(canvas.width, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(video, 0, 0);
  return canvas;
}

let audio: AudioContext | undefined;

/** 브라우저는 화면을 한 번 누른 뒤에만 소리를 허용한다. 누를 때마다 부르면 그때 준비한다. */
export function prepareShutterSound() {
  try {
    audio ??= new AudioContext();
    if (audio.state !== 'running') void audio.resume().catch(() => undefined);
  } catch {
    // 소리를 낼 수 없어도 촬영은 계속한다.
  }
}

/** 셔터가 열리고 닫히는 "찰칵" 소리를 직접 만든다. */
function playShutter() {
  if (audio?.state !== 'running') return;
  for (const { at, pitch, length } of [
    { at: 0, pitch: 3200, length: 0.04 },
    { at: 0.09, pitch: 1800, length: 0.07 },
  ]) {
    const size = Math.round(audio.sampleRate * length);
    const buffer = audio.createBuffer(1, size, audio.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < size; i++) {
      samples[i] = (Math.random() * 2 - 1) * (1 - i / size) ** 3;
    }
    const noise = new AudioBufferSourceNode(audio, { buffer });
    const tone = new BiquadFilterNode(audio, {
      type: 'bandpass',
      frequency: pitch,
      Q: 0.8,
    });
    noise.connect(tone).connect(audio.destination);
    noise.start(audio.currentTime + at);
  }
}

/**
 * 찰칵 소리와 함께 화면을 깜빡이고, 찍힌 컷을 잠깐 보여 준다.
 * 내 칸은 저장하는 사진이고, 친구 칸은 내 화면에 보이던 순간이다.
 * 영상을 멈추지 않고 위에 덮으므로 통화 소리는 이어진다. 돌려주는 함수로 바로 치운다.
 */
export function showShot(
  tiles: HTMLElement,
  myVideo: HTMLVideoElement,
  myPhoto: HTMLCanvasElement,
  onEnd: () => void,
) {
  playShutter();
  const added: HTMLElement[] = [];
  for (const video of tiles.querySelectorAll('video')) {
    const photo = video === myVideo ? myPhoto : mirrorOf(video);
    if (!photo) continue;
    video.after(photo);
    added.push(photo);
  }
  const flash = document.createElement('div');
  flash.className = 'flash';
  flash.style.animationDuration = `${FLASH_MS}ms`;
  document.body.append(flash);
  added.push(flash);

  const clear = () => {
    clearTimeout(timer);
    for (const element of added) element.remove();
  };
  const timer = window.setTimeout(() => {
    clear();
    onEnd();
  }, FLASH_MS + SHOW_MS);
  return clear;
}
