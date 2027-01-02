import { prepareCutouts } from './cutout';
import type { PickState } from './cut-picker';
import { drawStrip } from './frames';
import type { Cut, Frame } from './frames';

/** 저장하는 사진은 미리보기보다 가로세로 2배로 그린다. */
const SAVE_SCALE = 2;
const BACKGROUND_FAILED =
  '이 기기에서는 배경을 바꾸지 못해 원래 배경으로 나왔어요. 새로고침하면 다시 만들어요.';

/** 아이폰은 공유 창의 저장 메뉴로만 사진 앱에 바로 넣을 수 있다. 아이패드는 맥이라고 알려 준다. */
const isApple =
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1);

async function makePhoto(cuts: Cut[], frame: Frame, state: PickState) {
  const chosen = state.cutNos.map((cutNo) => cuts[cutNo - 1]);
  let backgroundFailed = false;
  if (state.background.type !== 'original') {
    const photos = chosen.flat().filter((photo) => photo !== null);
    await prepareCutouts(photos).catch((error: unknown) => {
      console.warn('배경을 바꾸지 못했습니다.', error);
      backgroundFailed = true;
    });
  }
  const canvas = document.createElement('canvas');
  const { filter, background } = state;
  drawStrip(canvas, chosen, frame, filter, background, SAVE_SCALE);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', 0.92),
  );
  if (!blob) throw new Error('사진 변환 실패');
  return { blob, backgroundFailed };
}

function fileName(extension: string) {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  return `네컷-${date}.${extension}`;
}

/** 공유 창을 열었으면 true. 파일로 내려받았으면 false. */
async function save({ file, url }: Result): Promise<boolean> {
  if (isApple && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return true;
    } catch (error) {
      // 공유 창을 그냥 닫은 것이다.
      if (error instanceof DOMException && error.name === 'AbortError')
        return true;
      // 버튼을 누른 지 오래되면 공유 창을 열 수 없다. 파일로 내려받는다.
    }
  }
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.click();
  return false;
}

/** idle이면 아직 없다. 저장을 누르면 그때 만든다. */
export type VideoState = 'idle' | 'ready' | 'failed';

interface VideoSource {
  /** 만들어 달라고 한다. 다 되면 setVideo로 알려 준다. */
  request: () => Promise<void>;
  get: () => Promise<Blob>;
}

/** 저장할 파일과 보여 줄 주소. 화면에 보이는 것이 그대로 저장된다. */
interface Result {
  file: File;
  url: string;
}

function saveButton(text: string, result: Result) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.onclick = () => void save(result);
  return button;
}

function notice(text: string) {
  const line = document.createElement('p');
  line.className = 'notice';
  line.setAttribute('role', 'status');
  line.textContent = text;
  return line;
}

/** 완성된 네컷 사진과 영상. 사진은 이 기기에서 바로 만들고, 영상은 서버가 만든 것을 받는다. */
export class ResultView {
  private readonly urls: string[] = [];
  private readonly videoBox = document.createElement('div');
  private closed = false;
  private videoState: VideoState = 'idle';
  /** 저장을 누르고 영상을 기다리는 중 */
  private waiting = false;

  constructor(
    root: HTMLElement,
    cuts: Cut[],
    frame: Frame,
    state: PickState,
    backgroundMissing: boolean,
    private readonly video: VideoSource,
  ) {
    const photoBox = document.createElement('div');
    photoBox.append(notice('네컷 사진을 만들고 있어요.'));
    root.replaceChildren(photoBox, this.videoBox);
    this.offerVideo();
    makePhoto(cuts, frame, state)
      .then(({ blob, backgroundFailed }) => {
        if (this.closed) return;
        const result = this.keep(blob, 'image/jpeg', 'jpg');
        // 버튼이 막힌 앱 안의 브라우저에서도 길게 눌러 저장할 수 있게 img로 보여 준다.
        const image = document.createElement('img');
        image.className = 'strip';
        image.alt = '완성된 네컷';
        image.src = result.url;
        photoBox.replaceChildren(
          image,
          saveButton('사진 저장하기', result),
          notice(
            backgroundFailed || backgroundMissing
              ? BACKGROUND_FAILED
              : navigator.maxTouchPoints > 0
                ? '저장되지 않으면 사진을 길게 눌러 저장해 주세요.'
                : '',
          ),
        );
      })
      .catch((error: unknown) => {
        console.error(error);
        photoBox.replaceChildren(
          notice('사진을 만들지 못했어요. 새로고침해 주세요.'),
        );
      });
  }

  /** 방 상태가 바뀔 때마다 부른다. */
  setVideo(state: VideoState) {
    if (this.closed || this.videoState === state) return;
    this.videoState = state;
    if (state === 'failed') {
      this.videoBox.replaceChildren(
        notice('영상은 만들지 못했어요. 사진은 저장할 수 있어요.'),
      );
    }
    if (state === 'ready' && this.waiting) void this.receiveVideo();
  }

  /** 누르기 전에는 만들지 않는다. 친구가 이미 만들었으면 바로 받는다. */
  private offerVideo(problem = '') {
    this.waiting = false;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '영상 저장하기';
    const status = notice(problem);
    button.onclick = async () => {
      this.waiting = true;
      button.disabled = true;
      button.textContent = '영상을 만들고 있어요';
      status.textContent = '다 되면 저절로 저장돼요. 잠시만 기다려 주세요.';
      try {
        await this.video.request();
      } catch (error) {
        if (this.closed) return;
        console.error(error);
        this.offerVideo('영상을 만들지 못했어요. 다시 눌러 주세요.');
        return;
      }
      // 이미 만들어 둔 영상이면 새로 알려 주지 않는다.
      if (this.videoState === 'ready') await this.receiveVideo();
    };
    this.videoBox.replaceChildren(button, status);
  }

  close() {
    this.closed = true;
    for (const url of this.urls) URL.revokeObjectURL(url);
  }

  private async receiveVideo() {
    if (!this.waiting) return;
    this.waiting = false;
    let blob: Blob;
    try {
      blob = await this.video.get();
    } catch (error) {
      if (this.closed) return;
      console.error(error);
      this.offerVideo('영상을 받지 못했어요. 다시 눌러 주세요.');
      return;
    }
    if (this.closed) return;
    const result = this.keep(blob, 'video/mp4', 'mp4');
    const status = notice('영상이 완성됐어요.');
    this.videoBox.replaceChildren(saveButton('영상 저장하기', result), status);
    const shared = await save(result);
    status.textContent = shared
      ? '저장하지 못했으면 다시 눌러 주세요.'
      : isApple
        ? '다운로드를 누르면 파일 앱에 저장돼요. 사진 앱에 넣으려면 위 버튼을 눌러 주세요.'
        : '영상을 저장했어요. 저장되지 않았으면 다시 눌러 주세요.';
  }

  private keep(blob: Blob, type: string, extension: string): Result {
    const file = new File([blob], fileName(extension), { type });
    const url = URL.createObjectURL(file);
    this.urls.push(url);
    return { file, url };
  }
}
