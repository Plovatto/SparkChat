export interface GridLayout {
  cols: number;
  tileWidth: number;
  tileHeight: number;
}

const LANDSCAPE_RATIO = 16 / 9;
const PORTRAIT_RATIO = 3 / 4;

export function bestGridLayout(width: number, height: number, count: number, gap: number): GridLayout {
  if (width <= 0 || height <= 0 || count <= 0) {
    return { cols: 1, tileWidth: 0, tileHeight: 0 };
  }
  const ratio = width >= height ? LANDSCAPE_RATIO : PORTRAIT_RATIO;
  let best: GridLayout = { cols: 1, tileWidth: 0, tileHeight: 0 };
  for (let cols = 1; cols <= count; cols += 1) {
    const rows = Math.ceil(count / cols);
    const byWidth = (width - gap * (cols - 1)) / cols;
    const byHeight = ((height - gap * (rows - 1)) / rows) * ratio;
    const tileWidth = Math.floor(Math.min(byWidth, byHeight));
    if (tileWidth > best.tileWidth) {
      best = { cols, tileWidth, tileHeight: Math.floor(tileWidth / ratio) };
    }
  }
  return best;
}
