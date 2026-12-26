import { Buffer } from 'node:buffer';
import { randomInt } from 'node:crypto';
import { encodePng, resize } from './image-codec.js';
import { boardWidth as w, boardHeight as h, pieceSize, maxPosition } from './puzzle-layout.js';

const coverage = distance => Math.max(0, Math.min(1, .5 - distance));

// 负值在轮廓内。圆角方块上方和右侧凸出，左侧凹进，用同一条轮廓画缺口和拼图块。
function edgeDistance(x, y) {
  const dx = Math.abs(x - 21) - 14, dy = Math.abs(y - 27) - 14;
  const box = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - 3;
  const top = Math.hypot(x - 21, y - 9) - 6;
  const right = Math.hypot(x - 39, y - 27) - 6;
  const notch = Math.hypot(x - 5, y - 27) - 6;
  return Math.max(Math.min(box, top, right), -notch);
}

export function createSliderPuzzle(picture) {
  const source = resize(picture, w, true);
  const start = (w - h) / 2 * w * 4;
  const board = Buffer.from(source.rgba.subarray(start, start + w * h * 4));
  // 透明题图先铺底，保证拼图块始终有可见的轮廓。
  for (let i = 0; i < board.length; i += 4) {
    if (board[i + 3] === 255) continue;
    const alpha = board[i + 3] / 255;
    for (let c = 0; c < 3; c++) board[i + c] = Math.round(board[i + c] * alpha + 240 * (1 - alpha));
    board[i + 3] = 255;
  }

  const answer = randomInt(pieceSize + 16, maxPosition + 1);
  const pieceY = randomInt(4, h - pieceSize - 3);
  const flipX = randomInt(2), flipY = randomInt(2);
  const tile = Buffer.alloc(pieceSize * pieceSize * 4);
  for (let y = 0; y < pieceSize; y++) {
    for (let x = 0; x < pieceSize; x++) {
      const d = edgeDistance(flipX ? pieceSize - x - .5 : x + .5, flipY ? pieceSize - y - .5 : y + .5);
      const inside = coverage(d);
      const rim = coverage(d - 1.25) - inside;
      if (!inside && !rim) continue;
      const src = ((pieceY + y) * w + answer + x) * 4;
      const dst = (y * pieceSize + x) * 4;
      const stroke = coverage(d + 1.4);
      for (let c = 0; c < 3; c++) {
        const color = board[src + c];
        if (inside) tile[dst + c] = Math.round(color * stroke + 255 * (1 - stroke));
        const shade = color * .24 + [12, 20, 35][c];
        board[src + c] = Math.round(color * (1 - inside - rim * .8) + shade * inside + 255 * rim * .8);
      }
      tile[dst + 3] = Math.round(inside * 255);
    }
  }
  return {
    answer, pieceY, image: encodePng({ w, h, rgba: board }),
    piece: encodePng({ w: pieceSize, h: pieceSize, rgba: tile }),
  };
}
