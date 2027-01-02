/** 금속 부품이 부딪치며 울리는 높이(Hz)와 크기. 배수가 아니어야 음정이 아닌 "찰칵"으로 들린다. */
const METAL = [
  [2350, 0.5],
  [3720, 0.8],
  [5230, 1],
  [6890, 0.7],
  [9100, 0.45],
];

/** 카메라 안에서 차례로 부딪치는 부품. "찰"에서 거울이 올라가 셔터가 열리고, "칵"에서 닫힌다. */
const HITS = [
  { at: 0, size: 0.75, ring: 0.007 },
  { at: 0.014, size: 0.45, ring: 0.004 },
  { at: 0.085, size: 1, ring: 0.009 },
  { at: 0.101, size: 0.4, ring: 0.005 },
];
const SECONDS = 0.18;
const PEAK = 0.95;

/** 카메라 셔터 소리를 만든다. 낮은 소리를 빼서 휴대폰 스피커에서도 또렷하다. */
export function shutterSamples(sampleRate: number) {
  const samples = new Float32Array(Math.round(sampleRate * SECONDS));
  for (const { at, size, ring } of HITS) {
    const start = Math.round(at * sampleRate);
    let before = 0;
    for (let i = start; i < samples.length; i++) {
      const t = (i - start) / sampleRate;
      // 이웃한 잡음의 차이만 쓰면 둔탁한 낮은 소리가 빠진다.
      const noise = Math.random() * 2 - 1;
      const hiss = (noise - before) * Math.exp(-t / (ring * 0.6));
      before = noise;
      let metal = 0;
      for (const [pitch, level] of METAL) {
        metal +=
          level * Math.sin(2 * Math.PI * pitch * t) * Math.exp(-t / ring);
      }
      samples[i] += size * (hiss * 0.45 + metal * 0.5);
    }
  }
  const loudest = samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
  return samples.map((s) => (s / loudest) * PEAK);
}
