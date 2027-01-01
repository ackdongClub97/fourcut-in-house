import { BACKGROUND_COLORS, loadBackgroundPhoto, ORIGINAL } from './background';
import type { Background } from './background';
import { prepareCutouts } from './cutout';
import { FILTERS } from './filters';
import type { FilterId } from './filters';
import { CELL, drawCut, drawStrip, PICK_COUNT } from './frames';
import type { Cut, Frame } from './frames';

/** 방장이 고르는 중인 내용. 참가자 화면은 이 값을 받아 똑같이 그린다. */
export interface PickState {
  step: 'cuts' | 'decorate';
  /** 고른 컷 번호(1부터). 고른 순서가 프레임에 들어가는 순서다. */
  cutNos: number[];
  filter: FilterId;
  /** 네컷 사진에만 넣는다. 영상은 원래 배경을 쓴다. */
  background: Background;
}

/** 방장만 넘긴다. 없으면 보기만 하는 참가자 화면이 된다. */
export interface HostActions {
  onChange: (state: PickState) => void;
  /** 끝날 때까지 확정 버튼을 다시 누르지 못한다. */
  onConfirm: (state: PickState) => void | Promise<void>;
  /** 친구도 볼 수 있게 배경 사진을 올리고 id를 받는다. */
  saveBackground?: (photo: Blob) => Promise<string>;
}

const toJpeg = (canvas: HTMLCanvasElement) =>
  new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('사진 변환 실패'))),
      'image/jpeg',
      0.9,
    ),
  );

/** 확정한 네컷. 배경을 바꿨으면 사람을 오려 낸 뒤 다시 그린다. */
export function finalStrip(cuts: Cut[], frame: Frame, state: PickState) {
  const strip = element('canvas', { className: 'strip' });
  strip.setAttribute('role', 'img');
  strip.setAttribute('aria-label', '완성된 네컷');
  const chosen = state.cutNos.map((cutNo) => cuts[cutNo - 1]);
  const draw = () =>
    drawStrip(strip, chosen, frame, state.filter, state.background);
  draw();
  if (state.background.type !== 'original') {
    const photos = chosen.flat().filter((photo) => photo !== null);
    prepareCutouts(photos).then(draw, (error: unknown) => {
      console.warn('배경을 바꾸지 못했습니다.', error);
    });
  }
  return strip;
}

let pickerCount = 0;

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag);
  Object.assign(created as object, props);
  return created;
}

/**
 * 컷 고르기 → 꾸미기(필터, 사진 배경). 뒤로 가기는 이 두 화면 사이에서만 된다.
 * 돌려주는 update로 방장이 고른 내용을 참가자 화면에 반영하고, destroy로 정리한다.
 */
export function showCutPicker(
  root: HTMLElement,
  cuts: Cut[],
  frame: Frame,
  host?: HostActions,
  initial: PickState = {
    step: 'cuts',
    cutNos: [],
    filter: 'none',
    background: ORIGINAL,
  },
) {
  let state = initial;
  const shot = cuts.filter((cut) => cut.some((photo) => photo));
  /** 찍힌 컷이 4개보다 적으면 있는 것만 고른다. */
  const need = Math.min(PICK_COUNT, shot.length);
  if (host && state.step === 'decorate') {
    // 새로고침해서 돌아와도 뒤로 가기로 컷 고르기에 갈 수 있게 한다.
    history.replaceState(null, '');
    history.pushState({ step: 'decorate' }, '');
  }
  const cleanup = new AbortController();
  const pickerNo = ++pickerCount;

  function change(next: Partial<PickState>) {
    state = { ...state, ...next };
    render();
    host?.onChange(state);
  }

  // 1. 컷 고르기 화면
  const count = element('p');
  count.setAttribute('role', 'status');
  const grid = element('div', { className: 'cuts' });
  const items = cuts.map((cut, i) => {
    const cutNo = i + 1;
    const button = element('button', { type: 'button' });
    const canvas = element('canvas', CELL);
    drawCut(canvas.getContext('2d')!, cut, frame, 'none');
    const badge = element('span');
    button.append(canvas, badge);
    button.onclick = () => {
      const { cutNos } = state;
      if (cutNos.includes(cutNo)) {
        change({ cutNos: cutNos.filter((no) => no !== cutNo) });
      } else if (cutNos.length < need) {
        change({ cutNos: [...cutNos, cutNo] });
      }
    };
    // 아무도 찍히지 않은 컷은 보여 주지 않는다.
    if (shot.includes(cut)) grid.append(button);
    return { cutNo, button, badge };
  });
  const next = element('button', {
    type: 'button',
    textContent: '다음: 꾸미기',
  });
  // 휴대폰의 뒤로 가기로도 컷 고르기로 돌아오도록 방문 기록을 남긴다.
  next.onclick = () => {
    history.pushState({ step: 'decorate' }, '');
    change({ step: 'decorate' });
  };
  const cutsScreen = element('div');
  cutsScreen.append(count, grid, next);

  // 2. 꾸미기 화면
  const strip = element('canvas', { className: 'strip' });
  strip.setAttribute('role', 'img');
  strip.setAttribute('aria-label', '완성될 네컷 미리보기');
  const filters = element('fieldset', { className: 'filters' });
  filters.disabled = !host;
  filters.append(element('legend', { textContent: '필터' }));
  const radios = FILTERS.map(({ id, name }) => {
    const radio = element('input', {
      type: 'radio',
      name: `filter-${pickerNo}`,
    });
    radio.onchange = () => change({ filter: id });
    const label = element('label');
    label.append(radio, name);
    filters.append(label);
    return { id, radio };
  });

  const backgrounds = element('fieldset', { className: 'filters' });
  backgrounds.disabled = !host;
  backgrounds.append(element('legend', { textContent: '사진 배경' }));
  const choices: Background[] = [
    ORIGINAL,
    ...BACKGROUND_COLORS.map(
      ({ color }) => ({ type: 'color', color }) as const,
    ),
  ];
  const backgroundRadios = choices.map((background, i) => {
    const radio = element('input', {
      type: 'radio',
      name: `background-${pickerNo}`,
    });
    radio.onchange = () => change({ background });
    const label = element('label');
    label.append(radio);
    if (background.type === 'color') {
      const swatch = element('span', { className: 'swatch' });
      swatch.style.background = background.color;
      label.append(swatch);
    }
    label.append(i === 0 ? '그대로' : BACKGROUND_COLORS[i - 1].name);
    backgrounds.append(label);
    return { background, radio };
  });
  const file = element('input', { type: 'file', accept: 'image/*' });
  const photoLabel = element('label');
  photoLabel.append(file, '내 사진');
  backgrounds.append(photoLabel);
  file.onchange = async () => {
    const [selected] = file.files ?? [];
    file.value = ''; // 같은 사진도 다시 고를 수 있게 한다.
    if (!selected) return;
    try {
      const photo = await loadBackgroundPhoto(selected);
      status.textContent = '친구에게도 보이도록 사진을 올리고 있어요.';
      const id = await host?.saveBackground?.(await toJpeg(photo));
      change({ background: { type: 'photo', photo, id } });
    } catch {
      status.textContent = '이 사진은 쓸 수 없어요. 다시 골라 주세요.';
    }
  };
  const videoNotice = element('p', {
    className: 'notice',
    textContent: '배경은 사진에만 들어가요. 영상은 원래 배경으로 나와요.',
  });
  const status = element('p', { className: 'notice' });
  status.setAttribute('role', 'status');

  const notice = element('p', {
    className: 'notice',
    textContent: '확정하면 사진, 필터, 배경을 바꿀 수 없어요.',
  });
  const confirm = element('button', {
    type: 'button',
    textContent: '이대로 확정하기',
  });
  confirm.onclick = async () => {
    confirm.disabled = true;
    await host?.onConfirm(state);
    confirm.disabled = false;
  };
  const back = element('button', {
    type: 'button',
    className: 'secondary',
    textContent: '뒤로: 컷 다시 고르기',
  });
  back.onclick = () => history.back();
  const decorateScreen = element('div');
  decorateScreen.append(
    filters,
    backgrounds,
    videoNotice,
    status,
    strip,
    notice,
    confirm,
    back,
  );

  if (host) {
    window.addEventListener(
      'popstate',
      (event) => {
        const wantsDecorate =
          (event.state as { step?: string } | null)?.step === 'decorate';
        const ready = state.cutNos.length === need;
        change({ step: wantsDecorate && ready ? 'decorate' : 'cuts' });
      },
      { signal: cleanup.signal },
    );
  }
  for (const control of [next, notice, confirm, back]) control.hidden = !host;

  let preparing = 0;
  /** 사람을 오려 낸 뒤 다시 그린다. 그동안은 확정하지 못하게 한다. */
  async function prepareBackground(chosen: Cut[]) {
    const turn = ++preparing;
    confirm.disabled = true;
    status.textContent = '사람을 찾아 배경을 지우고 있어요.';
    let text = '';
    try {
      const photos = chosen.flat().filter((photo) => photo !== null);
      const missed = await prepareCutouts(photos);
      if (missed > 0) {
        text = `사람을 찾지 못한 사진 ${missed}장은 원래 배경을 써요.`;
      }
    } catch (error) {
      console.error(error);
      text = '이 기기에서는 배경을 바꾸지 못했어요. 원래 배경을 써요.';
      if (turn === preparing && host) change({ background: ORIGINAL });
      else if (turn !== preparing) return;
      status.textContent = text;
      return;
    }
    if (turn !== preparing) return; // 그사이 다른 배경이나 컷을 골랐다.
    status.textContent = text;
    confirm.disabled = false;
    drawStrip(strip, chosen, frame, state.filter, state.background);
  }

  function render() {
    const { step, cutNos, filter, background } = state;
    cutsScreen.hidden = step !== 'cuts';
    decorateScreen.hidden = step !== 'decorate';

    const full = cutNos.length === need;
    for (const { cutNo, button, badge } of items) {
      const order = cutNos.indexOf(cutNo) + 1;
      badge.textContent = order ? String(order) : '';
      badge.hidden = !order;
      button.disabled = !host || (full && !order);
      button.classList.toggle('dim', full && !order);
      button.setAttribute('aria-pressed', String(order > 0));
      button.setAttribute(
        'aria-label',
        order
          ? `${cutNo}번째 사진, ${order}번 칸에 선택됨`
          : `${cutNo}번째 사진`,
      );
    }
    count.textContent = `${need}장 중 ${cutNos.length}장을 골랐어요.`;
    next.disabled = !full;

    for (const { id, radio } of radios) radio.checked = id === filter;
    for (const { background: choice, radio } of backgroundRadios) {
      radio.checked =
        choice.type === 'color'
          ? background.type === 'color' && background.color === choice.color
          : background.type === 'original';
    }
    photoLabel.classList.toggle('selected', background.type === 'photo');
    if (step !== 'decorate') return;

    const chosen = cutNos.map((cutNo) => cuts[cutNo - 1]);
    drawStrip(strip, chosen, frame, filter, background);
    if (background.type === 'original') {
      preparing++;
      status.textContent = '';
      confirm.disabled = false;
    } else {
      void prepareBackground(chosen);
    }
  }

  render();
  const guide = element('p', {
    textContent: '방장이 고르고 있어요. 고르는 모습이 여기에 보여요.',
    hidden: Boolean(host),
  });
  root.replaceChildren(guide, cutsScreen, decorateScreen);
  return {
    update(next: PickState) {
      state = next;
      render();
    },
    destroy: () => cleanup.abort(),
  };
}
