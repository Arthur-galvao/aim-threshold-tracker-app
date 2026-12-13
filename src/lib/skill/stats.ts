/** Utilitários estatísticos puros para o modelo de habilidade (Threshold v2). */

export function median(xs: number[]): number {
  if (xs.length === 0) return NaN;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Median absolute deviation: mediana de |x - mediana(xs)|. */
export function mad(xs: number[]): number {
  if (xs.length === 0) return NaN;
  const m = median(xs);
  return median(xs.map((x) => Math.abs(x - m)));
}

/** Estimador robusto de sigma para dados normais: 1.4826 * MAD. */
export function robustSigma(xs: number[]): number {
  return 1.4826 * mad(xs);
}

/** Theil-Sen: mediana das inclinações par a par. n < 2 (ou sem pares válidos) → 0. */
export function theilSenSlope(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return 0;
  const slopes: number[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dx = xs[j] - xs[i];
      if (dx === 0) continue;
      slopes.push((ys[j] - ys[i]) / dx);
    }
  }
  return slopes.length === 0 ? 0 : median(slopes);
}

/** Quantil da normal padrão (aproximação de Acklam, erro relativo < 1.2e-9). p ∈ (0,1). */
export function invNormCdf(p: number): number {
  const a=[-3.969683028665376e1,2.209460984245205e2,-2.759285104469687e2,1.383577518672690e2,-3.066479806614716e1,2.506628277459239];
  const b=[-5.447609879822406e1,1.615858368580409e2,-1.556989798598866e2,6.680131188771972e1,-1.328068155288572e1];
  const c=[-7.784894002430293e-3,-3.223964580411365e-1,-2.400758277161838,-2.549732539343734,4.374664141464968,2.938163982698783];
  const d=[7.784695709041462e-3,3.224671290700398e-1,2.445134137142996,3.754408661907416];
  const pl=0.02425, ph=1-pl;
  if(p<pl){const q=Math.sqrt(-2*Math.log(p));return(((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5])/((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1);}
  if(p<=ph){const q=p-0.5,r=q*q;return(((((a[0]*r+a[1])*r+a[2])*r+a[3])*r+a[4])*r+a[5])*q/(((((b[0]*r+b[1])*r+b[2])*r+b[3])*r+b[4])*r+1);}
  const q=Math.sqrt(-2*Math.log(1-p));return-(((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5])/((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1);
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

// Expected value (in units of sigma) of the session statistic
// s = median of the top min(3, n) log-scores, for n standard-normal draws.
// n < 3: the statistic is the single draw (n=1) or the mean of both draws
// (n=2), both unbiased, so the bias is 0. n = 3: median of all three, also
// unbiased by symmetry. n >= 4: the median of the top 3 is the 2nd largest
// draw; the table holds E[2nd largest] computed by numeric integration of
// x * n*(n-1) * Phi(x)^(n-2) * (1-Phi(x)) * phi(x) (Simpson, range [-8, 8]).
// For n > 60 the Blom approximation Phi^-1((n - 1.375) / (n + 0.25)) is used.
const SESSION_VALUE_BIAS_TABLE: number[] = [
  0, // n=0 (unused)
  0, // n=1
  0, // n=2
  0, // n=3
  0.297011, 0.495019, 0.641755, 0.757374, 0.852225, 0.932297, // n=4..9
  1.001357, 1.061916, 1.115732, 1.164077, 1.207902, 1.247935, // n=10..15
  1.284744, 1.318782, 1.350413, 1.379938, 1.407604, 1.433617, // n=16..21
  1.458155, 1.481365, 1.503377, 1.524301, 1.544233, 1.563259, // n=22..27
  1.581453, 1.59888, 1.6156, 1.631663, 1.647117, 1.662004, // n=28..33
  1.676362, 1.690225, 1.703625, 1.716589, 1.729143, 1.741312, // n=34..39
  1.753117, 1.764577, 1.775712, 1.786539, 1.797072, 1.807328, // n=40..45
  1.817318, 1.827057, 1.836555, 1.845824, 1.854874, 1.863714, // n=46..51
  1.872353, 1.8808, 1.889064, 1.89715, 1.905067, 1.91282, // n=52..57
  1.920417, 1.927862, 1.935162, // n=58..60
];

export function sessionValueBias(n: number): number {
  if (!Number.isFinite(n) || n < 4) return 0;
  const ni = Math.floor(n);
  if (ni < SESSION_VALUE_BIAS_TABLE.length) return SESSION_VALUE_BIAS_TABLE[ni];
  // Large-n approximation (Blom) for the expected 2nd largest.
  return invNormCdf((ni - 1.375) / (ni + 0.25));
}
