import {
  ApiError,
  finishClips,
  finishUploading,
  uploadClip,
  uploadPhoto,
} from './api';

const RETRY_MS = 2000;

/** 인터넷이 끊기면 될 때까지 다시 시도한다. 서버가 거절한 요청(4xx)은 다시 보내지 않는다. */
export async function retrying<T>(
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (;;) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    signal?.throwIfAborted();
  }
}

/** 찍은 사진과 영상을 하나씩 올린다. 통화가 느려지지 않도록 동시에 여러 개를 보내지 않는다. */
export class Uploads {
  private work: Promise<void> = Promise.resolve();
  private finishing: Promise<void> | undefined;

  constructor(
    private readonly code: string,
    private readonly token: string,
    private readonly signal: AbortSignal,
  ) {}

  add(cutNo: number, photo: Blob) {
    void this.queue(() => uploadPhoto(this.code, this.token, cutNo, photo));
  }

  /** 나가기 전에 남은 사진을 마저 올린다. 인터넷이 느리면 정해진 시간까지만 기다린다. */
  async flush(maxMs: number) {
    await Promise.race([
      this.work,
      new Promise((resolve) => setTimeout(resolve, maxMs)),
    ]);
  }

  /** 남은 사진까지 올린 뒤 다 올렸다고 알린다. 여러 번 불러도 한 번만 한다. */
  finish() {
    this.finishing ??= this.queue(() => finishUploading(this.code, this.token));
    return this.finishing;
  }

  /** 사진을 모두 올린 뒤에 부른다. 차례가 됐을 때 필요 없어진 컷은 보내지 않는다. */
  async sendClips(
    clips: (Blob | undefined)[],
    isNeeded: (cutNo: number) => boolean,
  ) {
    clips.forEach((clip, i) => {
      if (!clip) return;
      void this.queue(async () => {
        if (isNeeded(i + 1)) {
          await uploadClip(this.code, this.token, i + 1, clip);
        }
      });
    });
    await this.queue(() => finishClips(this.code, this.token));
  }

  private queue(work: () => Promise<void>) {
    this.work = this.work
      .then(() => retrying(work, this.signal))
      .catch((error: unknown) => {
        if (!this.signal.aborted) {
          console.warn('사진이나 영상을 올리지 못했습니다.', error);
        }
      });
    return this.work;
  }
}
