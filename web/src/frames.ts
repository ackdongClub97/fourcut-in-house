import { ORIGINAL } from './background';
import type { Background } from './background';
import { cutoutOf } from './cutout';
import { applyFilter } from './filters';
import type { FilterId } from './filters';

/** 프레임 번호는 서버(room.controller.ts)의 FRAME_IDS와 같아야 한다. */
export const FRAMES = [
  { id: 1, name: '블랙', background: '#111111', empty: '#2b2b2b' },
  { id: 2, name: '화이트', background: '#ffffff', empty: '#ececec' },
] as const;
export type Frame = (typeof FRAMES)[number];

export type Photo = HTMLCanvasElement | ImageBitmap;
/** 한 컷에서 참가자마다 사진 한 장. 그 컷을 못 찍은 자리는 null. */
export type Cut = (Photo | null)[];

export const PICK_COUNT = 4;
const WIDTH = 600;
const MARGIN = 30;
const GAP = 20;
const BOTTOM = 130;
export const CELL = { width: WIDTH - MARGIN * 2, height: 405 };
const HEIGHT =
  MARGIN + CELL.height * PICK_COUNT + GAP * (PICK_COUNT - 1) + BOTTOM;

/** 비율을 지키며 칸을 가득 채운다. 넘치는 부분은 가운데를 기준으로 자른다. */
function drawCover(
  ctx: CanvasRenderingContext2D,
  image: Photo,
  width: number,
  height: number,
  x = 0,
) {
  const scale = Math.max(width / image.width, height / image.height);
  const w = image.width * scale;
  const h = image.height * scale;
  ctx.drawImage(image, x + (width - w) / 2, (height - h) / 2, w, h);
}

/**
 * 배경을 그린다. 배경 사진은 한 컷 전체에 이어지게 놓아, 모두 같은 곳에 있는 것처럼 보이게 한다.
 * left는 이 칸이 컷 안에서 시작하는 위치다.
 */
function drawBackground(
  ctx: CanvasRenderingContext2D,
  background: Background,
  left: number,
) {
  if (background.type === 'color') {
    ctx.fillStyle = background.color;
    ctx.fillRect(0, 0, CELL.width, CELL.height);
  }
  if (background.type === 'photo') {
    drawCover(ctx, background.photo, CELL.width, CELL.height, -left);
  }
}

/** 컷 하나를 그린다. 사람 수만큼 세로로 나눠 나란히 놓는다. ctx는 이미 scale배로 커져 있어야 한다. */
export function drawCut(
  ctx: CanvasRenderingContext2D,
  cut: Cut,
  frame: Frame,
  filter: FilterId,
  background: Background = ORIGINAL,
  x = 0,
  y = 0,
  scale = 1,
) {
  cut.forEach((photo, i) => {
    const left = Math.round((CELL.width * i) / cut.length);
    const width = Math.round((CELL.width * (i + 1)) / cut.length) - left;
    if (!photo) {
      ctx.fillStyle = frame.empty;
      ctx.fillRect(x + left, y, width, CELL.height);
      return;
    }
    const tile = document.createElement('canvas');
    tile.width = width * scale;
    tile.height = CELL.height * scale;
    const tileCtx = tile.getContext('2d')!;
    tileCtx.scale(scale, scale);
    // 사람을 찾지 못한 사진은 원래 배경 그대로 쓴다.
    const person = background.type === 'original' ? undefined : cutoutOf(photo);
    if (person) drawBackground(tileCtx, background, left);
    drawCover(tileCtx, person ?? photo, width, CELL.height);
    tileCtx.resetTransform();
    applyFilter(tile, filter, scale);
    ctx.drawImage(tile, x + left, y, width, CELL.height);
  });
}

/** 네컷 전체를 그린다. 아직 고르지 않은 칸은 비워 둔다. 저장할 사진은 scale로 크게 그린다. */
export function drawStrip(
  canvas: HTMLCanvasElement,
  cuts: Cut[],
  frame: Frame,
  filter: FilterId,
  background: Background = ORIGINAL,
  scale = 1,
) {
  canvas.width = WIDTH * scale;
  canvas.height = HEIGHT * scale;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(scale, scale);
  ctx.fillStyle = frame.background;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  for (let i = 0; i < PICK_COUNT; i++) {
    const y = MARGIN + i * (CELL.height + GAP);
    const cut = cuts[i] ?? [null];
    drawCut(ctx, cut, frame, filter, background, MARGIN, y, scale);
  }
}
