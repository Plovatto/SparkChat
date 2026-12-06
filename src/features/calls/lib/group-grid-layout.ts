export interface GridLayout {
  cols: number;
  tileWidth: number;
  tileHeight: number;
}

export const MAX_TILE_WIDTH = 560;
export const MAX_TILE_HEIGHT = 420;
const TILE_RATIO = 16 / 11;
const PORTRAIT_WIDEST = 16 / 9;
const PORTRAIT_TALLEST = 3 / 4;

const EMPTY: GridLayout = { cols: 1, tileWidth: 0, tileHeight: 0 };

function tileFor(cellWidth: number, cellHeight: number, landscape: boolean): { width: number; height: number } {
  if (landscape) {
    const width = Math.min(cellWidth, MAX_TILE_WIDTH, cellHeight * TILE_RATIO, MAX_TILE_HEIGHT * TILE_RATIO);
    return { width, height: width / TILE_RATIO };
  }
  const width = Math.min(cellWidth, MAX_TILE_WIDTH, cellHeight * PORTRAIT_WIDEST);
  return { width, height: Math.min(cellHeight, MAX_TILE_HEIGHT, width / PORTRAIT_TALLEST) };
}

export function bestGridLayout(width: number, height: number, count: number, gap: number): GridLayout {
  if (width <= 0 || height <= 0 || count <= 0) {
    return EMPTY;
  }
  const landscape = width >= height;
  let best = EMPTY;
  let bestArea = 0;
  let bestRows = Number.POSITIVE_INFINITY;
  for (let cols = 1; cols <= count; cols += 1) {
    const rows = Math.ceil(count / cols);
    const cellWidth = (width - gap * (cols - 1)) / cols;
    const cellHeight = (height - gap * (rows - 1)) / rows;
    if (cellWidth <= 0 || cellHeight <= 0) {
      continue;
    }
    const tile = tileFor(cellWidth, cellHeight, landscape);
    const tileWidth = Math.floor(tile.width);
    const tileHeight = Math.floor(tile.height);
    const area = tileWidth * tileHeight;
    if (area > bestArea || (area === bestArea && area > 0 && rows < bestRows)) {
      best = { cols, tileWidth, tileHeight };
      bestArea = area;
      bestRows = rows;
    }
  }
  return best;
}
