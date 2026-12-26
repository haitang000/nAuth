// 前后端均以题图原始像素为单位。位置是拼图块画布左边缘的横坐标。
export const boardWidth = 256, boardHeight = 160, pieceSize = 48;
export const maxPosition = boardWidth - pieceSize;
export const validPosition = value => Number.isInteger(value) && value >= 0 && value <= maxPosition;
