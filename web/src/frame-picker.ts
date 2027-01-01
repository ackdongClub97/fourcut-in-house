import { drawStrip, FRAMES } from './frames';

/**
 * 프레임을 고르는 화면. 모두에게 같은 화면을 보여 주고, onSelect가 있는 방장만 고를 수 있다.
 */
export function showFramePicker(
  root: HTMLElement,
  selectedId: number,
  onSelect?: (frameId: number) => void,
) {
  const hadFocus = root.contains(document.activeElement);
  const list = document.createElement('fieldset');
  list.className = 'frames';
  list.disabled = !onSelect;
  const legend = document.createElement('legend');
  legend.textContent = '프레임';
  list.append(legend);

  for (const frame of FRAMES) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'frame';
    radio.checked = frame.id === selectedId;
    radio.onchange = () => onSelect?.(frame.id);
    const canvas = document.createElement('canvas');
    drawStrip(canvas, [], frame, 'none');
    label.append(radio, canvas, frame.name);
    list.append(label);
  }
  root.replaceChildren(list);
  // 다시 그려도 키보드로 고르던 위치를 잃지 않게 한다.
  if (hadFocus) list.querySelector<HTMLInputElement>(':checked')?.focus();
}
