import {
  confirmPick,
  getBackground,
  getCuts,
  getPhoto,
  getVideo,
  previewPick,
  requestVideo,
  uploadBackground,
} from './api';
import type { Pick } from './api';
import { ORIGINAL } from './background';
import { showCutPicker } from './cut-picker';
import type { PickState } from './cut-picker';
import { FRAMES } from './frames';
import type { Cut, Photo } from './frames';
import { ResultView } from './result';
import type { VideoState } from './result';
import { retrying } from './uploads';

const SHOTS = 8;

interface Options {
  root: HTMLElement;
  code: string;
  token: string;
  isHost: boolean;
  frameId: number | null;
  signal: AbortSignal;
  onError: (error: unknown) => void;
}

/** 모두의 사진을 받아 함께 고른다. 방장이 고른 내용만 오가고, 화면은 기기마다 직접 그린다. */
export class Picking {
  private readonly cuts: Promise<Cut[]>;
  private readonly backgrounds = new Map<string, Promise<Photo>>();
  private picker: ReturnType<typeof showCutPicker> | undefined;
  /** 가장 최근에 받은 상태만 그린다. 배경 사진을 받는 동안 더 새로운 것이 올 수 있다. */
  private turn = 0;
  private finished = false;
  private result: ResultView | undefined;
  private video: VideoState = 'idle';
  private unsent: Pick | undefined;
  private sending = false;

  constructor(private readonly options: Options) {
    this.cuts = this.loadCuts();
  }

  /**
   * 방이 바뀔 때마다 부른다. 방장은 처음 한 번만 서버의 값에서 이어서 고른다.
   * video는 확정한 뒤에만 있다.
   */
  async show(pick: Pick | null, video?: VideoState) {
    const confirmed = video !== undefined;
    if (video) {
      this.video = video;
      this.result?.setVideo(video);
    }
    const { root, isHost } = this.options;
    if (this.finished || (isHost && this.picker && !confirmed)) return;
    const turn = ++this.turn;
    const cuts = await this.cuts;
    const state = pick ? await this.toState(pick) : undefined;
    if (turn !== this.turn || this.options.signal.aborted) return;

    if (confirmed && state) {
      this.finished = true;
      this.picker?.destroy();
      // 배경 사진을 받지 못했으면 state에는 원래 배경이 들어 있다.
      const missing = pick?.background.type !== state.background.type;
      const { code, token, signal } = this.options;
      this.result = new ResultView(root, cuts, this.frame, state, missing, {
        request: () => retrying(() => requestVideo(code, token), signal),
        get: () => retrying(() => getVideo(code, token), signal),
      });
      this.result.setVideo(this.video);
    } else if (this.picker) {
      if (state) this.picker.update(state);
    } else {
      this.picker = showCutPicker(
        root,
        cuts,
        this.frame,
        isHost ? this.hostActions() : undefined,
        state,
      );
    }
  }

  destroy() {
    this.turn++;
    this.picker?.destroy();
    this.result?.close();
  }

  private get frame() {
    return FRAMES.find(({ id }) => id === this.options.frameId) ?? FRAMES[0];
  }

  private hostActions() {
    const { code, token, onError } = this.options;
    return {
      onChange: (state: PickState) => void this.send(toPick(state)),
      onConfirm: async (state: PickState) => {
        try {
          await confirmPick(code, token, toPick(state));
        } catch (error) {
          onError(error);
        }
      },
      saveBackground: async (photo: Blob) => {
        const { id } = await uploadBackground(code, token, photo);
        return id;
      },
    };
  }

  /** 빠르게 여러 번 눌러도 순서가 바뀌지 않도록, 하나가 끝난 뒤 가장 최근 것만 보낸다. */
  private async send(pick: Pick) {
    const { code, token, signal } = this.options;
    this.unsent = pick;
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.unsent && !this.finished) {
        await retrying(() => {
          const latest = this.unsent!;
          return previewPick(code, token, latest).then(() => {
            if (this.unsent === latest) this.unsent = undefined;
          });
        }, signal);
      }
    } catch (error) {
      // 확정한 뒤에 도착했거나 방이 닫힌 것이다. 확정할 때 전체를 다시 보낸다.
      this.unsent = undefined;
      if (!signal.aborted)
        console.warn('고른 내용을 보내지 못했습니다.', error);
    } finally {
      this.sending = false;
    }
  }

  private async loadCuts(): Promise<Cut[]> {
    const { code, token, signal } = this.options;
    const { slots, photos } = await retrying(
      () => getCuts(code, token),
      signal,
    );
    const cuts: Cut[] = Array.from({ length: SHOTS }, () =>
      slots.map(() => null),
    );
    await Promise.all(
      photos.map(async ({ slotNo, cutNo }) => {
        try {
          const blob = await retrying(
            () => getPhoto(code, token, cutNo, slotNo),
            signal,
          );
          cuts[cutNo - 1][slots.indexOf(slotNo)] =
            await createImageBitmap(blob);
        } catch (error) {
          if (signal.aborted) throw error;
          console.warn('사진 한 장을 열지 못했습니다.', error);
        }
      }),
    );
    return cuts;
  }

  private async toState(pick: Pick): Promise<PickState> {
    const { background } = pick;
    if (background.type !== 'photo') return { ...pick, background };
    try {
      const photo = await this.loadBackground(background.id);
      return { ...pick, background: { ...background, photo } };
    } catch {
      // 그사이 방장이 다른 배경으로 바꿨다. 곧 새 상태가 온다.
      return { ...pick, background: ORIGINAL };
    }
  }

  private loadBackground(id: string) {
    const { code, token, signal } = this.options;
    const loading =
      this.backgrounds.get(id) ??
      retrying(() => getBackground(code, token, id), signal).then((blob) =>
        createImageBitmap(blob),
      );
    this.backgrounds.set(id, loading);
    return loading;
  }
}

function toPick({ background, ...rest }: PickState): Pick {
  if (background.type !== 'photo') return { ...rest, background };
  // 서버에 올린 배경에는 항상 id가 있다.
  return { ...rest, background: { type: 'photo', id: background.id ?? '' } };
}
