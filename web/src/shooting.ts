import type { Clock } from './clock';
import { CELL } from './frames';

/** 한 컷의 결과. 카메라가 꺼져 있었거나 시각을 놓쳤으면 비어 있다. */
export interface Shot {
  photo?: Blob;
  clip?: Blob;
}

interface Options {
  /** 8번의 촬영 시각 (서버 시각, ms) */
  times: number[];
  clock: Clock;
  /** 내 카메라가 나오는 화면. 여기서 사진을 찍는다. */
  video: HTMLVideoElement;
  /** 남은 시간을 보여 줄 곳 */
  countdown: HTMLElement;
  onCaptured: (cutNo: number, capturedAt: number) => void;
  onPhoto: (cutNo: number, photo: Blob) => void;
}

const TICK_MS = 100;
const BIG_FROM_SECONDS = 5;
const FLASH_MS = 600;
/** 이보다 늦었으면 모두와 다른 순간이므로 찍지 않고 다음 컷으로 간다. */
const MAX_LATE_MS = 500;
const CLIP_BITS_PER_SECOND = 2_500_000;
const CLIP_TYPES = [
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4',
  'video/webm;codecs=vp9',
  'video/webm',
];

/** 카메라 화면만 녹화한다. 목소리는 녹화하지 않는다. 사진과 달리 좌우가 뒤집히지 않은 원본이다. */
class Clip {
  private readonly recorder: MediaRecorder;
  private readonly done: Promise<Blob | undefined>;

  constructor(readonly track: MediaStreamTrack) {
    const mimeType = CLIP_TYPES.find((type) =>
      MediaRecorder.isTypeSupported(type),
    );
    this.recorder = new MediaRecorder(new MediaStream([track]), {
      mimeType,
      videoBitsPerSecond: CLIP_BITS_PER_SECOND,
    });
    const parts: Blob[] = [];
    this.recorder.ondataavailable = ({ data }) => {
      if (data.size > 0) parts.push(data);
    };
    this.done = new Promise((resolve) => {
      this.recorder.onstop = () =>
        resolve(
          parts.length
            ? new Blob(parts, { type: this.recorder.mimeType })
            : undefined,
        );
    });
    this.recorder.start();
  }

  get recording() {
    return this.recorder.state === 'recording';
  }

  stop() {
    if (this.recorder.state !== 'inactive') this.recorder.stop();
    return this.done;
  }
}

/**
 * 정해진 시각마다 사진을 찍고, 그 전 20초를 녹화한다.
 * 시각을 모두 받아 두고 움직이므로 인터넷이 끊겨도 계속 찍는다.
 */
export class Shooting {
  /** 찍은 순서대로. 영상은 아직 이 기기에만 있다. */
  readonly shots: Shot[];
  private readonly timer: number;
  private shutter = 0;
  /** 다음에 찍을 컷 (0부터) */
  private next = -1;
  private clip: Clip | undefined;
  private wakeLock: WakeLockSentinel | undefined;
  private flashUntil = 0;
  private stopped = false;
  private warmedUp = false;
  private readonly saving: Promise<void>[] = [];

  constructor(private readonly options: Options) {
    this.shots = options.times.map(() => ({}));
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
    window.addEventListener('beforeunload', this.askBeforeLeaving);
    window.addEventListener('popstate', this.stayHere);
    document.addEventListener('visibilitychange', this.keepAwake);
    history.pushState(null, '');
    options.countdown.hidden = false;
    this.keepAwake();
    this.tick();
  }

  /** 촬영을 끝내고, 마지막 사진과 영상까지 저장되기를 기다린다. */
  async stop() {
    if (!this.stopped) {
      this.stopped = true;
      clearInterval(this.timer);
      clearTimeout(this.shutter);
      window.removeEventListener('beforeunload', this.askBeforeLeaving);
      window.removeEventListener('popstate', this.stayHere);
      document.removeEventListener('visibilitychange', this.keepAwake);
      void this.wakeLock?.release().catch(() => undefined);
      void this.clip?.stop();
      this.options.countdown.hidden = true;
    }
    await Promise.all(this.saving);
  }

  private tick() {
    if (!this.options.clock.synced) return;
    if (this.next === -1) this.schedule(0);
    this.record();
    // 처음 사진을 만들 때는 준비하느라 늦어질 수 있어, 첫 컷 전에 한 번 해 본다.
    if (!this.warmedUp) this.warmedUp = !!this.takePhoto();
    this.show();
  }

  /** 아직 지나지 않은 가장 빠른 컷을 예약한다. 중간에 돌아오면 다음 컷부터 찍는다. */
  private schedule(from: number) {
    const { clock, times } = this.options;
    const now = clock.now();
    const found = times.findIndex((time, i) => i >= from && time > now);
    this.next = found === -1 ? times.length : found;
    if (found === -1) return;
    this.shutter = window.setTimeout(
      () => this.shoot(found),
      times[found] - now,
    );
  }

  private shoot(index: number) {
    const { clock, times, onCaptured } = this.options;
    const late = clock.now() - times[index];
    // 예약한 뒤에 시계를 다시 맞췄으면 남은 시간만큼 더 기다린다.
    if (late < -5) return this.schedule(index);

    const capturedAt = clock.now();
    const photo = late <= MAX_LATE_MS ? this.takePhoto() : undefined;
    const clip = this.clip?.stop();
    this.clip = undefined;
    this.schedule(index + 1);
    if (!photo) return;
    this.record();
    this.flashUntil = clock.now() + FLASH_MS;
    this.show();
    onCaptured(index + 1, Math.round(capturedAt));
    this.saving.push(
      (async () => {
        const taken = await photo;
        this.shots[index].photo = taken;
        if (taken) this.options.onPhoto(index + 1, taken);
        this.shots[index].clip = await clip;
      })(),
    );
  }

  private takePhoto() {
    const { video } = this.options;
    if (!this.track() || video.readyState < video.HAVE_CURRENT_DATA) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d')!;
    // 찍을 때 보던 거울 모습 그대로 저장한다.
    ctx.translate(canvas.width, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(video, 0, 0);
    return new Promise<Blob | undefined>((resolve) =>
      canvas.toBlob((blob) => resolve(blob ?? undefined), 'image/jpeg', 0.92),
    );
  }

  private track() {
    const stream = this.options.video.srcObject as MediaStream | null;
    return stream?.getVideoTracks().find((t) => t.readyState === 'live');
  }

  /** 녹화가 멈춰 있으면 다시 시작한다. 카메라를 다시 켰을 때도 여기서 이어진다. */
  private record() {
    if (this.stopped || this.next >= this.options.times.length) return;
    const track = this.track();
    if (this.clip?.recording && this.clip.track === track) return;
    void this.clip?.stop();
    this.clip = undefined;
    if (!track || !('MediaRecorder' in window)) return;
    try {
      this.clip = new Clip(track);
    } catch (error) {
      // 녹화하지 못해도 사진은 계속 찍는다.
      console.warn('녹화를 시작하지 못했습니다.', error);
    }
  }

  private show() {
    const { clock, times, countdown } = this.options;
    const now = clock.now();
    const total = times.length;
    const flash = now < this.flashUntil;
    const seconds =
      this.next < total ? Math.ceil((times[this.next] - now) / 1000) : 0;
    const cut = document.createElement('span');
    cut.textContent = `${Math.min(this.next + 1, total)}/${total}번째 컷`;
    const left = document.createElement('strong');
    left.textContent = flash
      ? '찰칵!'
      : this.next < total
        ? `${Math.max(seconds, 0)}`
        : '끝!';
    countdown.classList.toggle(
      'big',
      flash || this.next >= total || seconds <= BIG_FROM_SECONDS,
    );
    countdown.replaceChildren(cut, left);
  }

  private readonly askBeforeLeaving = (event: BeforeUnloadEvent) =>
    event.preventDefault();

  /** 뒤로 가기를 실수로 눌러도 촬영 화면에 머문다. */
  private readonly stayHere = () => history.pushState(null, '');

  /** 찍는 동안 휴대폰 화면이 꺼지지 않게 한다. 다른 앱에 다녀오면 다시 요청한다. */
  private readonly keepAwake = async () => {
    if (document.visibilityState !== 'visible') return;
    try {
      this.wakeLock = await navigator.wakeLock?.request('screen');
      if (this.stopped) await this.wakeLock?.release();
    } catch {
      // 배터리 절약 중이면 거절된다. 촬영에는 지장이 없다.
    }
  };
}

/** 네컷에서 한 사람이 차지하는 칸의 모양 */
export const cellRatio = (people: number) =>
  `${CELL.width / people} / ${CELL.height}`;
