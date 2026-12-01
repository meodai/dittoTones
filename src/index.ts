import { oklch, oklab, parse, interpolate, differenceEuclidean, toGamut, type Oklch } from 'culori';

export type Ramp = Record<string, Oklch>;
export type { Oklch };

export interface DittoTonesOptions {
  ramps: Map<string, Ramp>;
  /** Preserve hue offsets (hue drift) from reference ramps (default: true) */
  preserveHueOffsets?: boolean;
  /** Map output to sRGB gamut (default: true) */
  gamutMap?: boolean;
}

export interface GenerateResult {
  inputColor: Oklch;
  matchedShade: string;
  method: 'exact' | 'single' | 'blend';
  sources: { name: string; diff: number; weight: number }[];
  scale: Record<string, Oklch>;
}

export class DittoTones {
  private ramps: Map<string, Ramp>;
  private shadeKeys: string[];
  private diff: (a: Oklch, b: Oklch) => number;
  private neutralRampName: string;
  private achromaticRamps = new Set<string>();
  /** Ramps vivid enough to define a hue direction; used as blend neighbours. */
  private blendRamps: string[] = [];
  /** Per ramp: its shades in OKLab, sorted by lightness. */
  private rampLabByL = new Map<string, { l: number; a: number; b: number }[]>();
  private preserveHueOffsets: boolean;
  private gamutMapEnabled: boolean;

  private static EXACT_THRESHOLD = 0.02;
  private static NEUTRAL_CHROMA = 0.02;
  /** Ramps peaking below this chroma (grays, browns, golds) are not blend neighbours. */
  private static MUTED_CHROMA = 0.09;
  /** Chroma range over which a ramp's hue goes from untrusted (0) to trusted (1). */
  private static HUE_TRUST_MIN = 0.02;
  private static HUE_TRUST_MAX = 0.06;

  private static hueTrust(c: number): number {
    const t =
      (c - DittoTones.HUE_TRUST_MIN) / (DittoTones.HUE_TRUST_MAX - DittoTones.HUE_TRUST_MIN);
    const x = Math.max(0, Math.min(1, t));
    return x * x * (3 - 2 * x);
  }

  constructor(options: DittoTonesOptions) {
    this.ramps = options.ramps;
    const firstRamp = this.ramps.values().next().value;
    if (!firstRamp) throw new Error('At least one ramp is required');
    this.shadeKeys = Object.keys(firstRamp);

    // Validate keys
    for (const [name, ramp] of this.ramps) {
      const keys = Object.keys(ramp);
      if (keys.length !== this.shadeKeys.length || !keys.every((k) => this.shadeKeys.includes(k))) {
        throw new Error(`Ramp ${name} has inconsistent keys`);
      }
    }

    this.diff = differenceEuclidean('oklch');
    this.preserveHueOffsets = options.preserveHueOffsets ?? true;
    this.gamutMapEnabled = options.gamutMap ?? true;

    for (const [name, ramp] of this.ramps) {
      const pts = Object.values(ramp)
        .filter(Boolean)
        .map((c) => {
          const lab = oklab(c)!;
          return { l: lab.l, a: lab.a, b: lab.b };
        })
        .sort((x, y) => x.l - y.l);
      this.rampLabByL.set(name, pts);
    }

    const neutral = this.findBestNeutralRamp();

    // Blend neighbours: vivid ramps; fall back to every chromatic ramp for sets
    // that are muted throughout.
    const maxChroma = (r: Ramp) => Math.max(...Object.values(r).map((c) => c?.c ?? 0));
    const chromatic = [...this.ramps.keys()].filter((n) => !this.achromaticRamps.has(n));
    const vivid = chromatic.filter((n) => maxChroma(this.ramps.get(n)!) >= DittoTones.MUTED_CHROMA);
    this.blendRamps = vivid.length >= 2 ? vivid : chromatic;
    this.neutralRampName = neutral.name;
    if (neutral.avgChroma > DittoTones.NEUTRAL_CHROMA) {
      console.warn(
        `dittoTones: no neutral ramp detected — the least chromatic ramp "${neutral.name}" ` +
          `(avg chroma ${neutral.avgChroma.toFixed(3)}) will be used for low-chroma inputs.`
      );
    }
  }

  private findBestNeutralRamp(): { name: string; avgChroma: number } {
    let best = { name: '', avgChroma: Infinity };
    for (const [rampName, ramp] of this.ramps) {
      let total = 0,
        count = 0;
      for (const c of Object.values(ramp)) {
        if (c) {
          total += c.c ?? 0;
          count++;
        }
      }
      const avg = count > 0 ? total / count : Infinity;
      if (avg < DittoTones.NEUTRAL_CHROMA) this.achromaticRamps.add(rampName);
      if (avg < best.avgChroma) best = { name: rampName, avgChroma: avg };
    }
    return best;
  }

  generate(color: string): GenerateResult {
    const parsed = oklch(parse(color));
    if (!parsed) throw new Error(`Invalid color: ${color}`);

    if ((parsed.c ?? 0) < DittoTones.NEUTRAL_CHROMA) {
      return this.generateNeutral(parsed);
    }

    const { rampName, shade, diff } = this.findClosestMatch(parsed);

    if (diff < DittoTones.EXACT_THRESHOLD) {
      return this.generateFromSingleRamp(parsed, rampName, shade, diff);
    }

    const neighbors = this.findHueNeighbors(parsed);
    if (!neighbors) {
      return this.generateFromSingleRamp(parsed, rampName, shade, diff);
    }

    return this.generateBlended(parsed, neighbors);
  }

  /** A ramp's hue at lightness `l`, interpolated in OKLab between its shades. */
  private rampHueAt(name: string, l: number): number {
    const pts = this.rampLabByL.get(name)!;
    let a = pts[0].a,
      b = pts[0].b;
    if (l >= pts[pts.length - 1].l) {
      ({ a, b } = pts[pts.length - 1]);
    } else {
      for (let i = 0; i < pts.length - 1; i++) {
        const p = pts[i],
          q = pts[i + 1];
        if (l >= p.l && l <= q.l) {
          const t = q.l - p.l > 1e-9 ? (l - p.l) / (q.l - p.l) : 0;
          a = p.a + (q.a - p.a) * t;
          b = p.b + (q.b - p.b) * t;
          break;
        }
      }
    }
    return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  }

  /**
   * The nearest blend ramp on each side of the input hue (measured at the
   * input's lightness) and the share of the clockwise one. An input sitting on
   * a ramp's hue gets that ramp at 100%, so switching neighbours is seamless.
   */
  private findHueNeighbors(color: Oklch) {
    if (this.blendRamps.length < 2 || color.h === undefined) return null;
    const h = color.h;
    let ccw = { name: '', dist: Infinity }; // lower hue
    let cw = { name: '', dist: Infinity }; // higher hue
    for (const name of this.blendRamps) {
      const up = (this.rampHueAt(name, color.l) - h + 360) % 360;
      const down = (360 - up) % 360;
      if (up < cw.dist) cw = { name, dist: up };
      if (down < ccw.dist) ccw = { name, dist: down };
    }
    if (cw.name === ccw.name) {
      // Input sits exactly on this ramp's hue; pair it with the next ramp up.
      cw = { name: '', dist: Infinity };
      for (const name of this.blendRamps) {
        if (name === ccw.name) continue;
        const up = (this.rampHueAt(name, color.l) - h + 360) % 360;
        if (up < cw.dist) cw = { name, dist: up };
      }
    }
    const total = ccw.dist + cw.dist;
    const cwWeight = total > 0 ? ccw.dist / total : 0;
    return { ccw: ccw.name, cw: cw.name, cwWeight };
  }

  /** Closest distance between `color` and any shade of the ramp. */
  private rampDiff(color: Oklch, name: string): number {
    let best = Infinity;
    for (const c of Object.values(this.ramps.get(name)!)) {
      if (c) best = Math.min(best, this.diff(color, c as Oklch));
    }
    return best;
  }

  private findClosestMatch(color: Oklch) {
    let best = { rampName: '', shade: '', diff: Infinity };
    for (const [rampName, ramp] of this.ramps) {
      for (const [shade, rampColor] of Object.entries(ramp)) {
        if (!rampColor) continue;
        const distance = this.diff(color, rampColor as Oklch);
        if (distance < best.diff) best = { rampName, shade, diff: distance };
      }
    }
    return best;
  }

  private generateNeutral(parsed: Oklch): GenerateResult {
    const rampName = this.neutralRampName;
    const ramp = this.ramps.get(rampName)!;
    const shade = this.findClosestShadeInRamp(parsed, ramp);

    // Compute actual distance to the closest neutral shade
    const matchedInRamp = ramp[shade];
    const diff = matchedInRamp ? this.diff(parsed, matchedInRamp as Oklch) : 0;

    // buildScale preserves any hue tint and chroma tint from the input (its
    // low-chroma branch shifts chroma additively), and rescales lightness with
    // the same piecewise-linear mapping as chromatic scales. For achromatic
    // input (h: undefined) it keeps each shade's own ramp hue.
    // Hue offsets are skipped: a gray ramp's hue is noise, not intent.
    const scale = this.buildScale(ramp, parsed, shade, false);

    return {
      inputColor: parsed,
      matchedShade: shade,
      method: diff < DittoTones.EXACT_THRESHOLD ? 'exact' : 'single',
      sources: [{ name: rampName, diff, weight: 1 }],
      scale,
    };
  }

  private generateFromSingleRamp(
    parsed: Oklch,
    rampName: string,
    shade: string,
    diff: number
  ): GenerateResult {
    const ramp = this.ramps.get(rampName)!;
    const scale = this.buildScale(ramp, parsed, shade);
    return {
      inputColor: parsed,
      matchedShade: shade,
      method: diff < DittoTones.EXACT_THRESHOLD ? 'exact' : 'single',
      sources: [{ name: rampName, diff, weight: 1 }],
      scale,
    };
  }

  private generateBlended(
    parsed: Oklch,
    { ccw, cw, cwWeight }: { ccw: string; cw: string; cwWeight: number }
  ): GenerateResult {
    // Larger share first in `sources`
    const [first, second, t] = cwWeight > 0.5 ? [cw, ccw, 1 - cwWeight] : [ccw, cw, cwWeight];
    const ramp1 = this.ramps.get(first)!;
    const ramp2 = this.ramps.get(second)!;

    const blendedRamp: Ramp = {};
    for (const shadeKey of this.shadeKeys) {
      const c1 = ramp1[shadeKey] as Oklch,
        c2 = ramp2[shadeKey] as Oklch;
      if (!c1 || !c2) continue;
      // Blend in oklab (rectangular) rather than oklch: hue interpolation can't
      // wrap the wrong way. The slight chroma loss when the ramps' hues differ
      // is re-anchored to the input chroma by buildScale afterwards.
      blendedRamp[shadeKey] = oklch(interpolate([c1, c2], 'oklab')(t)) as Oklch;
    }

    const shade = this.findClosestShadeInRamp(parsed, blendedRamp);
    const scale = this.buildScale(blendedRamp, parsed, shade);

    return {
      inputColor: parsed,
      matchedShade: shade,
      method: 'blend',
      sources: [
        { name: first, diff: this.rampDiff(parsed, first), weight: 1 - t },
        { name: second, diff: this.rampDiff(parsed, second), weight: t },
      ],
      scale,
    };
  }

  private findClosestShadeInRamp(color: Oklch, ramp: Ramp) {
    let best = { shade: '', diff: Infinity };
    for (const [shade, c] of Object.entries(ramp)) {
      if (!c) continue;
      const d = this.diff(color, c as Oklch);
      if (d < best.diff) best = { shade, diff: d };
    }
    return best.shade;
  }

  private buildScale(
    ramp: Ramp,
    target: Oklch,
    matchedShade: string,
    allowHueOffsets = true
  ): Record<string, Oklch> {
    // Achromatic input (e.g. pure gray) has h: undefined — keep each shade's
    // own ramp hue instead of falling back to hue 0 (red).
    const targetHue = target.h;
    const matchedPt = ramp[matchedShade];
    const matchedHue = matchedPt?.h ?? 0;
    const useOffsets = this.preserveHueOffsets && allowHueOffsets && targetHue !== undefined;
    const matchedTrust = DittoTones.hueTrust(matchedPt?.c ?? 0);

    const rotated: Record<string, Oklch> = {};
    for (const [shade, pt] of Object.entries(ramp)) {
      if (!pt) continue;
      let h = targetHue ?? pt.h;
      if (useOffsets) {
        // Preserve hue offsets from the reference ramp relative to the matched shade.
        // Real design-system ramps often have deliberate hue shifts across the lightness
        // range (e.g. Tailwind yellows drift toward orange, blues toward violet in darks).
        // Hue is meaningless near zero chroma, so offsets fade out where either the
        // shade or the matched shade has too little chroma to trust its hue.
        let hueOffset = (pt.h ?? 0) - matchedHue;
        if (hueOffset > 180) hueOffset -= 360;
        if (hueOffset < -180) hueOffset += 360;
        hueOffset *= matchedTrust * DittoTones.hueTrust(pt.c ?? 0);
        h = (((targetHue! + hueOffset) % 360) + 360) % 360;
      }
      rotated[shade] = { mode: 'oklch', l: pt.l, c: pt.c ?? 0, h };
    }

    const generated = rotated[matchedShade];
    if (!generated) {
      return rotated;
    }

    // Instead of a constant shift (L + delta), we use piecewise linear interpolation
    // anchored at 0 and 1. This prevents:
    // 1. Lighter shades becoming too dark when the matched shade is darkened
    // 2. Lighter shades getting clamped to white (and losing distinction) when lightened
    const scaleL = (l: number) => {
      if (Math.abs(l - generated.l) < 0.000001) return target.l;

      if (l < generated.l) {
        if (generated.l <= 0.000001) return target.l;
        return l * (target.l / generated.l);
      } else {
        if (generated.l >= 0.999999) return target.l;
        return target.l + ((l - generated.l) * (1 - target.l)) / (1 - generated.l);
      }
    };

    const targetC = target.c ?? 0;
    const generatedC = generated.c ?? 0;

    let scaleC: (c: number) => number;
    if (generatedC > DittoTones.NEUTRAL_CHROMA) {
      const ratio = targetC / generatedC;
      if (targetC > generatedC) {
        const logGenC = Math.log(generatedC);
        // Guard against degenerate k when generatedC is near 1.0 (log ≈ 0)
        // or when log values would produce extreme exponents
        if (Math.abs(logGenC) < 1e-6) {
          scaleC = (c) => c * ratio;
        } else {
          const k = Math.log(targetC) / logGenC;
          // Clamp k to a sane range to prevent extreme pow() results
          const safeK = Math.max(-10, Math.min(10, k));
          scaleC = (c) => {
            if (c <= 0) return 0;
            return Math.min(c * ratio, Math.pow(c, safeK));
          };
        }
      } else {
        scaleC = (c) => c * ratio;
      }
    } else {
      const diff = targetC - generatedC;
      scaleC = (c) => c + diff;
    }

    const gamutMap = this.gamutMapEnabled ? toGamut('rgb', 'oklch') : null;
    const scale: Record<string, Oklch> = {};
    for (const [shade, color] of Object.entries(rotated)) {
      const raw: Oklch = {
        mode: 'oklch',
        l: Math.max(0, Math.min(1, scaleL(color.l))),
        c: Math.max(0, scaleC(color.c ?? 0)),
        h: color.h,
      };
      scale[shade] = gamutMap ? (oklch(gamutMap(raw)) as Oklch) : raw;
    }

    return scale;
  }

  get rampNames() {
    return Array.from(this.ramps.keys());
  }
  get shades() {
    return this.shadeKeys;
  }
}
