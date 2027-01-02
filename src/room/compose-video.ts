import ffmpegStatic from 'ffmpeg-static';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 패키지의 타입이 ESM에 맞지 않아 직접 적는다. 지원하지 않는 컴퓨터에서는 null이다. */
const ffmpegPath = ffmpegStatic as unknown as string | null;

/** 사진(web/src/frames.ts)과 같은 모양을 1.2배로 그린다. H.264에 맞게 모두 짝수여야 한다. */
const SCALE = 1.2;
const WIDTH = 720;
const MARGIN = 36;
const GAP = 24;
const BOTTOM = 156;
const CELL = { width: 648, height: 486 };
const CUTS = 4;
/** web/src/frames.ts의 FRAMES와 같아야 한다. */
const FRAMES: Record<number, { background: string; empty: string }> = {
  1: { background: '0x111111', empty: '0x2b2b2b' },
  2: { background: '0xffffff', empty: '0xececec' },
};

const SECONDS = 5;
const FPS = 30;
const TOTAL_FRAMES = SECONDS * FPS;
/** 비정상적으로 긴 영상을 모두 읽지 않는다. */
const MAX_INPUT_SECONDS = 60;

/** 한 칸에 넣을 파일. 영상을 쓸 수 없으면 사진, 사진도 없으면 빈칸이다. */
export interface Source {
  clip?: { file: string; format: 'mp4' | 'webm' };
  photo?: string;
}

export interface Strip {
  /** 고른 순서대로의 컷. 컷마다 왼쪽부터 한 사람씩. */
  cuts: Source[][];
  frameId: number;
  filter: string;
}

/** 내용의 앞부분으로 영상 형식을 알아낸다. 그 밖의 형식은 받지 않는다. */
export function clipFormat(body: Buffer): 'mp4' | 'webm' | undefined {
  if (body.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4';
  if (body.subarray(0, 4).toString('hex') === '1a45dfa3') return 'webm';
}

function ffmpeg(args: string[], cwd: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error('FFmpeg가 없습니다.'));
    const child = spawn(
      ffmpegPath,
      ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'].concat(args),
      {
        cwd,
        signal,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    let message = '';
    child.stderr.on('data', (data: Buffer) => {
      message = (message + data.toString()).slice(-2000);
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`FFmpeg ${code}: ${message}`)),
    );
  });
}

// 아래 색 계산은 화면의 web/src/filters.ts가 쓰는 캔버스의 겹치기 방식과 같다.
const softLight = (base: number, color: number) => {
  if (color <= 0.5) return base - (1 - 2 * color) * base * (1 - base);
  const d =
    base <= 0.25 ? ((16 * base - 12) * base + 4) * base : Math.sqrt(base);
  return base + (2 * color - 1) * (d - base);
};
const screen = (base: number, color: number) => base + color - base * color;
const mix = (base: number, over: number, alpha: number) =>
  base + (over - base) * alpha;
const channel = (color: number, index: number) =>
  ((color >> (16 - index * 8)) & 255) / 255;

/** 빨강, 초록, 파랑마다 따로 바꾸는 색. index는 0, 1, 2. */
const CURVES: Record<string, (value: number, index: number) => number> = {
  mono: (v) => mix(v, softLight(v, 1), 0.15),
  soft: (v, i) => mix(v, softLight(v, channel(0xffe3ea, i)), 0.35),
  warm: (v, i) => {
    const warm = mix(v, softLight(v, channel(0xff9a3c, i)), 0.35);
    return mix(warm, screen(warm, channel(0x3a1e08, i)), 0.35);
  },
};
const CURVE_FILE = 'filter.cube';

function curveTable(filter: string) {
  const curve = CURVES[filter];
  const rows = Array.from({ length: 256 }, (_, value) =>
    [0, 1, 2].map((i) => curve(value / 255, i).toFixed(6)).join(' '),
  );
  return `LUT_1D_SIZE 256\n${rows.join('\n')}\n`;
}

/** 필터 하나를 FFmpeg의 처리 과정으로 바꾼다. width는 한 사람 칸의 너비다. */
function filterSteps(filter: string, width: number) {
  const curve = `lut1d=file=${CURVE_FILE}`;
  if (filter === 'mono') {
    const gray = '.3:.59:.11:0';
    return [`colorchannelmixer=${gray}:${gray}:${gray}`, curve].join(',');
  }
  if (filter === 'warm') return curve;
  if (filter === 'soft') {
    // 줄였다가 다시 늘려 흐린 사진을 만들고 밝게 겹친다.
    const size = (length: number, divisor: number) =>
      Math.max(1, Math.round(length / SCALE / divisor));
    const resize = (divisor: number, flags: string) =>
      `scale=${size(width, divisor)}:${size(CELL.height, divisor)}:flags=${flags}`;
    const blur = [
      ...[1, 2, 4, 8, 16].map((divisor) => resize(divisor, 'area')),
      ...[8, 4, 2].map((divisor) => resize(divisor, 'bilinear')),
      `scale=${width}:${CELL.height}:flags=bilinear`,
    ].join(',');
    return (
      `split[sharp][copy];[copy]${blur},split[blur1][blur2];` +
      `[blur1][sharp]blend=all_mode=normal:all_opacity=0.35[mixed];` +
      `[mixed][blur2]blend=all_mode=screen:all_opacity=0.3,${curve}`
    );
  }
  return 'null';
}

/**
 * 한 사람의 칸을 5초로 만든다. 영상, 사진, 빈칸 순서로 열 수 있는 것을 쓴다.
 * 영상은 마지막 장면이 사진을 찍은 순간이므로 끝을 기준으로 자른다.
 */
async function makeTile(
  { clip, photo }: Source,
  output: string,
  width: number,
  strip: Strip,
  cwd: string,
  signal: AbortSignal,
) {
  const { height } = CELL;
  const cover = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1`;
  const look = `format=gbrp,${filterSteps(strip.filter, width)}`;
  const choices: string[][] = [];
  if (clip) {
    // 사진은 이미 거울 방향이지만 영상은 원본이므로 뒤집는다. 짧으면 첫 장면을 늘린다.
    const last = `fps=${FPS},reverse,tpad=stop_mode=clone:stop_duration=${SECONDS},trim=end_frame=${TOTAL_FRAMES},reverse,setpts=N/${FPS}/TB`;
    const demuxer = clip.format === 'mp4' ? 'mov' : 'matroska';
    choices.push(
      // 올라온 파일이 다른 파일이나 주소를 읽게 하지 못하도록 형식을 정해 둔다.
      `-protocol_whitelist file -f ${demuxer} -t ${MAX_INPUT_SECONDS} -i ${clip.file} -filter_complex`
        .split(' ')
        .concat(`[0:v:0]${cover},hflip,${last},${look}`),
    );
  }
  if (photo) {
    // 한 번만 읽고 복제한다. 반복해서 읽게 하면, 열 수 없는 사진에서 끝나지 않는다.
    const repeat = `loop=loop=${TOTAL_FRAMES - 1}:size=1,setpts=N/${FPS}/TB`;
    choices.push(
      `-f image2 -framerate ${FPS} -i ${photo} -filter_complex`
        .split(' ')
        .concat(`[0:v]${cover},${look},${repeat}`),
    );
  }
  const { empty } = frameOf(strip.frameId);
  const blank = `color=c=${empty}:s=${width}x${height}:r=${FPS}:d=${SECONDS}`;
  choices.push(['-f', 'lavfi', '-i', blank]);

  let failure: unknown;
  for (const choice of choices) {
    try {
      // 중간 파일이므로 색을 잃지 않는 것 중에서 빠른 형식을 쓴다.
      const finish =
        '-abort_on empty_output -an -c:v libx264rgb -preset ultrafast -qp 0 -pix_fmt bgr24';
      await ffmpeg([...choice, ...finish.split(' '), output], cwd, signal);
      return;
    } catch (error) {
      if (signal.aborted) throw error;
      failure = error;
    }
  }
  throw failure;
}

const frameOf = (frameId: number) => FRAMES[frameId] ?? FRAMES[1];
/** 네 칸이 동시에 움직이는 무음 MP4를 만든다. 파일은 모두 cwd 안에 있다. */
export async function composeVideo(
  strip: Strip,
  cwd: string,
  output: string,
  signal: AbortSignal,
) {
  if (strip.filter in CURVES) {
    await writeFile(join(cwd, CURVE_FILE), curveTable(strip.filter));
  }
  const inputs: string[] = [];
  const steps: string[] = [];
  for (let i = 0; i < CUTS; i++) {
    // 찍힌 컷이 4개보다 적으면 빈칸으로 둔다.
    const people = strip.cuts[i] ?? [{}];
    const width = CELL.width / people.length;
    const labels: string[] = [];
    for (const [person, source] of people.entries()) {
      const tile = `tile-${i}-${person}.mkv`;
      await makeTile(source, tile, width, strip, cwd, signal);
      labels.push(`[${inputs.length / 2}:v]`);
      inputs.push('-i', tile);
    }
    const top = i === 0 ? MARGIN : GAP;
    const height = top + CELL.height + (i === CUTS - 1 ? BOTTOM : 0);
    const row = people.length > 1 ? `hstack=inputs=${people.length},` : '';
    steps.push(
      `${labels.join('')}${row}pad=${WIDTH}:${height}:${MARGIN}:${top}:color=${frameOf(strip.frameId).background}[row${i}]`,
    );
  }
  const rows = steps.map((_, i) => `[row${i}]`).join('');
  steps.push(
    `${rows}vstack=inputs=${CUTS},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p`,
  );
  await ffmpeg(
    [
      ...inputs,
      '-filter_complex',
      steps.join(';'),
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-movflags',
      '+faststart',
      output,
    ],
    cwd,
    signal,
  );
}
