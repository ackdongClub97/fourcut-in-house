export const FILTERS = [
  { id: 'none', name: '원본' },
  { id: 'mono', name: '흑백' },
  { id: 'soft', name: '뽀샤시' },
  { id: 'warm', name: '따뜻하게' },
] as const;
export type FilterId = (typeof FILTERS)[number]['id'];

/**
 * 단계마다 절반으로 줄였다가 같은 단계로 늘려 부드럽게 흐린다.
 * 크게 그린 사진은 그만큼 더 줄여, 미리보기와 똑같이 흐려 보이게 한다.
 */
function blurred(source: HTMLCanvasElement, scale: number) {
  const draw = (from: HTMLCanvasElement, divisor: number) => {
    const to = document.createElement('canvas');
    to.width = Math.max(1, Math.round(source.width / divisor));
    to.height = Math.max(1, Math.round(source.height / divisor));
    const ctx = to.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(from, 0, 0, to.width, to.height);
    return to;
  };
  return [1, 2, 4, 8, 16, 8, 4, 2]
    .map((divisor) => divisor * scale)
    .reduce(draw, source);
}

/**
 * 사진에 필터를 입힌다.
 * 아이폰 사파리에서 ctx.filter를 쓸 수 없는 버전이 있어, 색을 겹치는 방식만 쓴다.
 */
export function applyFilter(
  canvas: HTMLCanvasElement,
  filter: FilterId,
  scale = 1,
) {
  if (filter === 'none') return;
  const ctx = canvas.getContext('2d')!;
  const { width, height } = canvas;
  const overlay = (
    mode: GlobalCompositeOperation,
    color: string,
    alpha: number,
  ) => {
    ctx.globalCompositeOperation = mode;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, width, height);
  };

  ctx.save();
  if (filter === 'mono') {
    overlay('saturation', '#808080', 1);
    overlay('soft-light', '#ffffff', 0.15);
  }
  if (filter === 'soft') {
    // 흐린 사진을 밝게 겹쳐 빛이 번지게 한다.
    const small = blurred(canvas, scale);
    ctx.imageSmoothingQuality = 'high';
    ctx.globalAlpha = 0.35;
    ctx.drawImage(small, 0, 0, width, height);
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = 0.3;
    ctx.drawImage(small, 0, 0, width, height);
    overlay('soft-light', '#ffe3ea', 0.35);
  }
  if (filter === 'warm') {
    overlay('soft-light', '#ff9a3c', 0.35);
    overlay('screen', '#3a1e08', 0.35);
  }
  ctx.restore();
}
