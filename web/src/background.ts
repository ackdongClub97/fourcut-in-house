import type { Photo } from './frames';

/** 네컷 사진의 배경. 영상에는 넣지 않는다. */
export type Background =
  | { type: 'original' }
  | { type: 'color'; color: string }
  | { type: 'photo'; photo: Photo };

export const ORIGINAL: Background = { type: 'original' };
export const BACKGROUND_COLORS = [
  { name: '화이트', color: '#ffffff' },
  { name: '핑크', color: '#f8c8d8' },
  { name: '하늘', color: '#bcdff8' },
  { name: '그레이', color: '#9aa0a6' },
];

const MAX_SIDE = 1600;

/** 고른 사진을 배경으로 쓸 크기로 줄인다. 사진은 이 브라우저 안에서만 쓴다. */
export async function loadBackgroundPhoto(file: File): Promise<Photo> {
  const image = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  return canvas;
}
