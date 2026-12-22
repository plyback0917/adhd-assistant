// The shrinking timer: an amber wedge that gets smaller as time runs out. Time you can see,
// rather than a number to read. Below 420px wide the same time shows as a thin bar instead.

/** SVG disc; `left` and `total` in minutes. */
export function disc(size, left, total, label) {
  const frac = Math.max(0, Math.min(1, total > 0 ? left / total : 0));
  const r = size / 2;
  const rr = r - 4;
  let wedge = "";
  if (frac >= 0.999) wedge = `<circle class="wedge" cx="${r}" cy="${r}" r="${rr}"></circle>`;
  else if (frac > 0) {
    const a = 2 * Math.PI * frac;
    const x = r + rr * Math.sin(a);
    const y = r - rr * Math.cos(a);
    wedge = `<path class="wedge" d="M${r},${r} L${r},${r - rr} A${rr},${rr} 0 ${frac > 0.5 ? 1 : 0},1 ${x.toFixed(1)},${y.toFixed(1)} Z"></path>`;
  }
  return `<svg class="disc" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="${label}">
    <circle class="track" cx="${r}" cy="${r}" r="${rr}"></circle>${wedge}<circle class="rim" cx="${r}" cy="${r}" r="${rr}"></circle></svg>`;
}

/** The same time as a bar, for narrow windows. */
export function bar(left, total, label) {
  const pct = Math.max(0, Math.min(100, total > 0 ? (100 * left) / total : 0));
  return `<div class="leavebar" role="img" aria-label="${label}"><div style="width:${pct.toFixed(1)}%"></div></div>`;
}
