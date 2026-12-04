import { describe, it, expect } from 'vitest';
import { differenceEuclidean, type Oklch } from 'culori';
import { DittoTones, type GenerateResult } from './index';
import { tailwindRamps } from './ramps/tailwind';
import { radixRamps } from './ramps/radix';

const deltaE = differenceEuclidean('oklab');

function hueDist(a: number, b: number) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

describe('hue offsets', () => {
  it('are on by default and follow the reference drift (yellow -> orange in darks)', () => {
    const on = new DittoTones({ ramps: tailwindRamps }).generate('#f5d000');
    const off = new DittoTones({ ramps: tailwindRamps, preserveHueOffsets: false }).generate(
      '#f5d000'
    );
    const inputHue = on.inputColor.h!;
    // Tailwind's amber/yellow darks sit ~40-50° toward orange
    expect(inputHue - on.scale['950'].h!).toBeGreaterThan(25);
    expect(hueDist(off.scale['950'].h!, inputHue)).toBeLessThan(10);
  });

  it('keeps the input color at the matched shade', () => {
    for (const input of ['#f5d000', '#3b82f6', '#e11d48', 'oklch(0.6 0.12 160)']) {
      const r = new DittoTones({ ramps: tailwindRamps }).generate(input);
      expect(deltaE(r.scale[r.matchedShade], r.inputColor)).toBeLessThan(0.02);
    }
  });

  it('are not applied to tinted neutrals', () => {
    // gamutMap off: sRGB clipping alone nudges the hue of near-white shades
    const r = new DittoTones({ ramps: tailwindRamps, gamutMap: false }).generate(
      'oklch(0.6 0.015 60)'
    );
    for (const c of Object.values(r.scale)) expect(c.h).toBeCloseTo(60, 5);
  });

  it('ignore hue noise from low-chroma blends (yellow blended with a tinted gray)', () => {
    // Previously the dark shades of this yellow input came out blue (~215-280°)
    for (const h of [113, 113.5, 114, 115]) {
      const r = new DittoTones({ ramps: tailwindRamps }).generate(`oklch(0.7 0.08 ${h})`);
      for (const c of Object.values(r.scale)) {
        if (c.c > 0.02) expect(hueDist(c.h!, h)).toBeLessThan(60);
      }
    }
  });
});

describe('blend neighbours', () => {
  const signed = (from: number, to: number) => ((to - from + 540) % 360) - 180;

  for (const [name, ramps] of [
    ['tailwind', tailwindRamps],
    ['radix', radixRamps],
  ] as const) {
    it(`${name}: blends the ramps on either side of the input hue`, () => {
      const d = new DittoTones({ ramps });
      // rampHueAt is private; it gives each ramp's hue at the input lightness
      const hueAt = (n: string, l: number) => (d as any).rampHueAt(n, l) as number;
      for (const [l, c] of [
        [0.8, 0.16],
        [0.5, 0.14],
      ]) {
        for (let h = 0; h < 360; h += 3) {
          const r = d.generate(`oklch(${l} ${c} ${h})`);
          if (r.method !== 'blend') continue;
          const [a, b] = r.sources.map((s) => signed(h, hueAt(s.name, l)));
          expect(a * b).toBeLessThanOrEqual(1e-6);
        }
      }
    });
  }

  it('does not use muted ramps (grays, browns) as blend partners', () => {
    const d = new DittoTones({ ramps: radixRamps });
    const muted = ['gray', 'mauve', 'slate', 'sage', 'olive', 'sand', 'bronze', 'gold', 'brown'];
    for (let h = 0; h < 360; h += 5) {
      const r = d.generate(`oklch(0.6 0.06 ${h})`);
      if (r.method === 'blend') {
        for (const s of r.sources) expect(muted).not.toContain(s.name);
      }
    }
  });
});

describe('continuity', () => {
  // Sweeping the input around the hue wheel must not make the palette jump
  // while the matched shade stays the same. (A change of matched shade
  // re-anchors the whole scale by design, so those steps are skipped.)
  const cases: [string, Map<string, Record<string, Oklch>>][] = [
    ['tailwind', tailwindRamps],
    ['radix', radixRamps],
  ];
  const STEP = 0.5;
  const MAX_DELTA_E = 0.06;

  for (const [name, ramps] of cases) {
    for (const preserveHueOffsets of [true, false]) {
      it(`${name}, hue offsets ${preserveHueOffsets ? 'on' : 'off'}`, () => {
        const d = new DittoTones({ ramps, preserveHueOffsets });
        let worst = 0;
        for (const [l, c] of [
          [0.8, 0.16],
          [0.6, 0.15],
          [0.45, 0.12],
          [0.7, 0.08],
        ]) {
          let prev: GenerateResult | null = null;
          for (let h = 0; h <= 360; h += STEP) {
            const r = d.generate(`oklch(${l} ${c} ${h})`);
            if (prev && prev.matchedShade === r.matchedShade) {
              for (const k of Object.keys(r.scale)) {
                worst = Math.max(worst, deltaE(prev.scale[k], r.scale[k]));
              }
            }
            prev = r;
          }
        }
        expect(worst).toBeLessThan(MAX_DELTA_E);
      });
    }
  }
});
