/** 촬영 기능이 생기기 전에 컷 고르기 화면을 확인하는 개발용 페이지. 배포에는 들어가지 않는다. */
import { showCutPicker } from './cut-picker';
import { FRAMES } from './frames';
import type { Cut } from './frames';

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const frameSelect = $<HTMLSelectElement>('frame');
const peopleSelect = $<HTMLSelectElement>('people');
const files = $<HTMLInputElement>('files');
const SHOTS = 8;
let photos: ImageBitmap[] = [];
let destroy = () => {};

for (const frame of FRAMES) {
  frameSelect.add(new Option(frame.name, String(frame.id)));
}

/** 사람마다 배경색이 다르고 컷마다 자세가 조금씩 다른 그림을 그린다. */
function samplePhoto(person: number, cut: number) {
  const canvas = document.createElement('canvas');
  canvas.width = 360;
  canvas.height = 640;
  const ctx = canvas.getContext('2d')!;
  const sky = ctx.createLinearGradient(0, 0, 0, 640);
  sky.addColorStop(0, ['#7cc4ff', '#ffb3c7', '#b6e3a1'][person]);
  sky.addColorStop(1, ['#dff1ff', '#fff0d9', '#f4ffd9'][person]);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 360, 640);
  const circle = (x: number, y: number, r: number, color: string) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  };
  const x = 180 + Math.sin(cut * 2 + person) * 20;
  circle(x, 620, 150, ['#3b5bdb', '#e8590c', '#7048e8'][person]);
  circle(x, 295, 98, ['#3a2a20', '#6b3f22', '#1f1f28'][person]);
  circle(x, 320, 84, '#f2c9a5');
  circle(x - 30, 310, 8, '#222');
  circle(x + 30, 310, 8, '#222');
  ctx.strokeStyle = '#a33';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(x, 335, 14 + (cut % 4) * 6, 0.2, Math.PI - 0.2);
  ctx.stroke();
  ctx.fillStyle = '#222';
  ctx.font = 'bold 44px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(String(cut + 1), 180, 170);
  return canvas;
}

function render() {
  const people = Number(peopleSelect.value);
  const frame = FRAMES.find((f) => f.id === Number(frameSelect.value))!;
  const cuts: Cut[] = Array.from({ length: SHOTS }, (_, cut) =>
    Array.from({ length: people }, (_, person) => {
      if (photos.length) return photos[(cut * people + person) % photos.length];
      // 마지막 컷은 한 명이 끊긴 경우를 보여 준다.
      return cut === SHOTS - 1 && person === people - 1
        ? null
        : samplePhoto(person, cut);
    }),
  );
  $('result').textContent = '';
  destroy();
  const guest = showCutPicker($('guest'), cuts, frame);
  const host = showCutPicker($('stage'), cuts, frame, {
    onChange: (state) => guest.update(state),
    onConfirm: ({ cutNos, filter, background }) => {
      $('result').textContent =
        `확정: ${cutNos.join(', ')}번 컷, 필터 ${filter}, 배경 ${background.type}`;
    },
  });
  destroy = host.destroy;
}

frameSelect.onchange = render;
peopleSelect.onchange = render;
files.onchange = async () => {
  photos = await Promise.all(
    [...(files.files ?? [])].map((file) => createImageBitmap(file)),
  );
  render();
};
render();
