import { prepareCutouts } from './cutout';
import type { PickState } from './cut-picker';
import { drawStrip } from './frames';
import type { Cut, Frame } from './frames';

/** 저장하는 사진은 미리보기보다 가로세로 2배로 그린다. */
const SAVE_SCALE = 2;
const BACKGROUND_FAILED =
  '이 기기에서는 배경을 바꾸지 못해 원래 배경으로 나왔어요. 새로고침하면 다시 만들어요.';

/** 아이폰은 공유 창의 "이미지 저장"으로만 사진 앱에 바로 넣을 수 있다. 아이패드는 맥이라고 알려 준다. */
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

function fileName() {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  return `네컷-${date}.jpg`;
}

async function save(file: File, url: string) {
  if (isApple && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (error) {
      // 공유 창을 그냥 닫은 것이다.
      if (error instanceof DOMException && error.name === 'AbortError') return;
    }
  }
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.click();
}

/**
 * 완성된 네컷과 저장 버튼. 화면에 보이는 사진이 그대로 저장되는 파일이다.
 * 돌려주는 함수로 정리한다.
 */
export function showResult(
  root: HTMLElement,
  cuts: Cut[],
  frame: Frame,
  state: PickState,
  backgroundMissing: boolean,
) {
  let url: string | undefined;
  let closed = false;
  const status = document.createElement('p');
  status.className = 'notice';
  status.setAttribute('role', 'status');
  status.textContent = '네컷 사진을 만들고 있어요.';
  root.replaceChildren(status);

  async function make() {
    const { blob, backgroundFailed } = await makePhoto(cuts, frame, state);
    if (closed) return;
    const file = new File([blob], fileName(), { type: 'image/jpeg' });
    const photoUrl = URL.createObjectURL(file);
    url = photoUrl;
    // 버튼이 막힌 앱 안의 브라우저에서도 길게 눌러 저장할 수 있게 img로 보여 준다.
    const image = document.createElement('img');
    image.className = 'strip';
    image.alt = '완성된 네컷';
    image.src = photoUrl;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '사진 저장하기';
    button.onclick = () => void save(file, photoUrl);
    status.textContent =
      backgroundFailed || backgroundMissing
        ? BACKGROUND_FAILED
        : navigator.maxTouchPoints > 0
          ? '저장되지 않으면 사진을 길게 눌러 저장해 주세요.'
          : '';
    root.replaceChildren(image, button, status);
  }
  make().catch((error: unknown) => {
    console.error(error);
    if (!closed) {
      status.textContent = '사진을 만들지 못했어요. 새로고침해 주세요.';
    }
  });

  return () => {
    closed = true;
    if (url) URL.revokeObjectURL(url);
  };
}
