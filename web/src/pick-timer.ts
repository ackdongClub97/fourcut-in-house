import type { Clock } from './clock';

const TICK_MS = 200;
const HURRY_SECONDS = 10;

interface Options {
  /** 서버가 정한 마감 시각 (서버 시각, ms) */
  until: number;
  clock: Clock;
  countdown: HTMLElement;
  onEnd: () => void;
}

/** 고르기와 꾸미기에 남은 시간을 보여 준다. 확정은 서버가 하므로, 방장이 끊겨도 끝난다. */
export class PickTimer {
  private readonly timer: number;
  private ended = false;

  constructor(private readonly options: Options) {
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  stop() {
    clearInterval(this.timer);
    this.options.countdown.hidden = true;
    this.options.countdown.classList.remove('picking', 'big');
  }

  private tick() {
    const { until, clock, countdown, onEnd } = this.options;
    if (!clock.synced) return;
    const seconds = Math.max(0, Math.ceil((until - clock.now()) / 1000));
    const label = document.createElement('span');
    label.textContent = seconds > 0 ? '고르고 꾸미는 시간' : '시간이 끝났어요';
    const left = document.createElement('strong');
    left.textContent = `${seconds}`;
    countdown.classList.add('picking');
    countdown.classList.toggle('big', seconds <= HURRY_SECONDS);
    countdown.replaceChildren(label, left);
    countdown.hidden = false;
    if (seconds > 0 || this.ended) return;
    this.ended = true;
    onEnd();
  }
}
