import { BadRequestException } from '@nestjs/common';
import { SHOT_COUNT } from './shooting.service.js';

export const PICK_COUNT = 4;
/** 컷 고르기와 꾸미기를 합친 시간 */
export const PICK_SECONDS = 100;
/** 화면의 web/src/filters.ts와 같아야 한다. */
const FILTERS = ['none', 'mono', 'soft', 'warm'];

/** 방장이 고른 내용. 참가자 화면은 이 값으로 똑같이 그린다. */
export interface Pick {
  step: 'cuts' | 'decorate';
  /** 고른 순서가 프레임에 들어가는 순서다. */
  cutNos: number[];
  filter: string;
  background:
    | { type: 'original' }
    | { type: 'color'; color: string }
    | { type: 'photo'; id: string };
}

/**
 * 시간이 끝났을 때의 결과. 고른 컷과 꾸민 내용은 그대로 두고 모자란 컷만 채운다.
 * 많은 사람이 찍힌 컷부터 쓰고, 채운 컷은 찍은 순서대로 넣는다.
 */
export function completePick(
  pick: Pick | null,
  photos: { cutNo: number }[],
  backgroundId: string | null,
): Pick {
  const people = new Map<number, number>();
  for (const { cutNo } of photos) {
    people.set(cutNo, (people.get(cutNo) ?? 0) + 1);
  }
  const chosen = (pick?.cutNos ?? []).filter((no) => people.has(no));
  const filled = [...people]
    .filter(([no]) => !chosen.includes(no))
    .sort(([a, countA], [b, countB]) => countB - countA || a - b)
    .slice(0, PICK_COUNT - chosen.length)
    .map(([no]) => no)
    .sort((a, b) => a - b);
  let background = pick?.background ?? { type: 'original' };
  // 배경 사진을 막 바꿨으면 앞의 사진은 이미 지워졌으므로 새 사진을 쓴다.
  if (background.type === 'photo') {
    background = backgroundId
      ? { type: 'photo', id: backgroundId }
      : { type: 'original' };
  }
  return {
    step: 'decorate',
    cutNos: [...chosen, ...filled],
    filter: pick?.filter ?? 'none',
    background,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function parseBackground(
  value: unknown,
  backgroundId: string | null,
): Pick['background'] | undefined {
  if (!isRecord(value)) return;
  const { type, color, id } = value;
  if (type === 'original') return { type };
  if (type === 'color' && typeof color === 'string') {
    return /^#[0-9a-f]{6}$/i.test(color) ? { type, color } : undefined;
  }
  if (type === 'photo' && id === backgroundId && backgroundId) {
    return { type, id: backgroundId };
  }
}

/** 방장이 보낸 값에서 쓸 것만 꺼낸다. 이 값은 다른 참가자의 화면으로 전달된다. */
export function parsePick(body: unknown, backgroundId: string | null): Pick {
  if (isRecord(body)) {
    const { step, cutNos, filter } = body;
    const background = parseBackground(body.background, backgroundId);
    if (
      (step === 'cuts' || step === 'decorate') &&
      Array.isArray(cutNos) &&
      cutNos.length <= PICK_COUNT &&
      new Set(cutNos).size === cutNos.length &&
      cutNos.every(
        (no) => Number.isInteger(no) && no >= 1 && no <= SHOT_COUNT,
      ) &&
      typeof filter === 'string' &&
      FILTERS.includes(filter) &&
      background
    ) {
      return { step, cutNos: cutNos as number[], filter, background };
    }
  }
  throw new BadRequestException('고른 내용이 올바르지 않습니다.');
}
