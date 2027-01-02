import wasmLoaderPath from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryPath from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import type { ImageSegmenter } from '@mediapipe/tasks-vision';
import type { Photo } from './frames';

/** 사람으로 볼 확률이 이 사이면 경계로 보고 반투명하게 둔다. */
const EDGE = { from: 0.35, to: 0.75 };
/** 사람이 차지하는 넓이가 이보다 작으면 사람을 찾지 못한 것으로 본다. */
const MIN_PERSON_AREA = 0.02;
/** 인식에 쓰는 사진의 긴 변. 모델이 작은 사진으로 판단하므로 이 정도면 충분하다. */
const MAX_SIDE = 720;

let segmenter: Promise<ImageSegmenter> | undefined;
/** 사진마다 한 번만 인식한다. null은 사람을 찾지 못했다는 뜻이다. */
const cutouts = new WeakMap<Photo, HTMLCanvasElement | null>();

/** 인식 도구는 크기가 커서, 배경을 처음 바꿀 때만 내려받는다. */
function loadSegmenter() {
  segmenter ??= import('@mediapipe/tasks-vision')
    .then(({ ImageSegmenter }) =>
      ImageSegmenter.createFromOptions(
        { wasmLoaderPath, wasmBinaryPath },
        {
          baseOptions: {
            modelAssetPath: '/selfie_segmenter.tflite',
            delegate: 'CPU',
          },
          runningMode: 'IMAGE',
        },
      ),
    )
    .catch((error: unknown) => {
      segmenter = undefined; // 다음에 다시 시도할 수 있게 한다.
      throw error;
    });
  return segmenter;
}

function cut(tool: ImageSegmenter, photo: Photo): HTMLCanvasElement | null {
  const scale = Math.min(1, MAX_SIDE / Math.max(photo.width, photo.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(photo.width * scale);
  canvas.height = Math.round(photo.height * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(photo, 0, 0, canvas.width, canvas.height);

  const result = tool.segment(canvas);
  const mask = result.confidenceMasks?.at(-1);
  if (!mask) {
    result.close();
    return null;
  }
  const { width, height } = mask;
  const alpha = new ImageData(width, height);
  let area = 0;
  mask.getAsFloat32Array().forEach((confidence, i) => {
    const t = (confidence - EDGE.from) / (EDGE.to - EDGE.from);
    const visible = Math.min(1, Math.max(0, t));
    area += visible;
    alpha.data[i * 4 + 3] = visible * 255;
  });
  result.close();
  if (area / (width * height) < MIN_PERSON_AREA) return null;

  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = width;
  maskCanvas.height = height;
  maskCanvas.getContext('2d')!.putImageData(alpha, 0, 0);
  // 저장할 사진이 흐려지지 않도록 원래 크기에서 사람인 부분만 남긴다.
  canvas.width = photo.width;
  canvas.height = photo.height;
  ctx.drawImage(photo, 0, 0);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(maskCanvas, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** 사진에서 사람만 오려 둔다. 사람을 찾지 못한 사진의 수를 돌려준다. */
export async function prepareCutouts(photos: Photo[]): Promise<number> {
  const tool = await loadSegmenter();
  for (const photo of photos) {
    if (cutouts.has(photo)) continue;
    // 한 장마다 쉬어 화면이 멈추지 않게 한다.
    await new Promise((resolve) => setTimeout(resolve));
    if (!cutouts.has(photo)) cutouts.set(photo, cut(tool, photo));
  }
  return photos.filter((photo) => !cutouts.get(photo)).length;
}

/** 오려 둔 사람. 아직 준비되지 않았거나 사람을 찾지 못했으면 undefined. */
export const cutoutOf = (photo: Photo) => cutouts.get(photo) ?? undefined;
