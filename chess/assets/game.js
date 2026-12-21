import { Chess, Chessground } from './chess-core.js';
import { createReview } from './review.js';

const $ = id => document.getElementById(id);
const game = new Chess();
const promotionNames = { q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' };
let mode = 'friend';
let playerColor = 'white';
let orientation = 'white';
let promotion = null;
let engine = null;
let engineReady = false;
let engineThinking = false;
const board = Chessground($('board'), {
  orientation,
  animation: { enabled: true, duration: 180 },
  movable: { free: false, showDests: true, events: { after: onMove } },
});
const review = createReview(board, returnToGame);

function engineTurn() {
  return mode === 'engine' && game.turn() !== playerColor[0];
}

function renderGame() {
  const turn = game.turn() === 'w' ? 'white' : 'black';
  const history = game.history({ verbose: true });
  const last = history.at(-1);
  const canMove = !game.isGameOver() && !engineTurn();
  const dests = new Map();
  if (canMove) {
    for (const move of game.moves({ verbose: true })) {
      if (!dests.has(move.from)) dests.set(move.from, []);
      if (!dests.get(move.from).includes(move.to)) dests.get(move.from).push(move.to);
    }
  }
  board.set({
    fen: game.fen(), orientation, turnColor: turn,
    movable: { color: canMove ? turn : undefined, dests },
    draggable: { enabled: true }, selectable: { enabled: true },
    premovable: { enabled: true }, drawable: { enabled: true, autoShapes: [] },
    lastMove: last ? [last.from, last.to] : undefined,
    check: game.isCheck() ? turn : false,
  });
  const name = turn === 'white' ? 'White' : 'Black';
  let status = `${name} to move${game.isCheck() ? ' — Check' : ''}`;
  if (game.isCheckmate()) status = `Checkmate — ${turn === 'white' ? 'Black' : 'White'} wins`;
  else if (game.isStalemate()) status = 'Draw — stalemate';
  else if (game.isThreefoldRepetition()) status = 'Draw — threefold repetition';
  else if (game.isInsufficientMaterial()) status = 'Draw — insufficient material';
  else if (game.isDraw()) status = 'Draw';
  $('status').textContent = status;
  $('moves').replaceChildren();
  for (let i = 0; i < history.length; i += 2) {
    const row = document.createElement('div');
    row.className = 'move-row';
    for (const text of [`${i / 2 + 1}.`, history[i].san, history[i + 1]?.san || '']) {
      const span = document.createElement('span');
      span.textContent = text;
      row.append(span);
    }
    $('moves').append(row);
  }
  $('moves').scrollTop = $('moves').scrollHeight;
}

function playMove(from, to, promotion = 'q') {
  if (review.active || game.isGameOver()) return false;
  try {
    game.move({ from, to, promotion });
  } catch {
    renderGame();
    return false;
  }
  if (mode === 'friend') orientation = game.turn() === 'w' ? 'white' : 'black';
  renderGame();
  requestEngineMove();
  return true;
}

function onMove(from, to) {
  if (review.active) return;
  if (engineTurn() || game.isGameOver()) return renderGame();
  const moves = game.moves({ square: from, verbose: true }).filter(move => move.to === to);
  if (!moves.length) return renderGame();
  if (!moves.some(move => move.isPromotion())) return playMove(from, to);
  promotion = { from, to };
  $('promotion-choices').replaceChildren();
  for (const [piece, name] of Object.entries(promotionNames)) {
    const button = document.createElement('button');
    button.textContent = name;
    button.onclick = () => {
      if (!promotion) return;
      const { from, to } = promotion;
      cancelPromotion();
      playMove(from, to, piece);
    };
    $('promotion-choices').append(button);
  }
  $('promotion').hidden = false;
  renderGame();
}

function cancelPromotion() {
  promotion = null;
  $('promotion').hidden = true;
}

function stopEngine() {
  engine?.terminate();
  engine = null;
  engineReady = engineThinking = false;
}

function startEngine() {
  if (engine || mode !== 'engine' || review.active || game.isGameOver()) return;
  $('engine-status').textContent = 'Loading Stockfish…';
  let worker;
  try {
    worker = new Worker('./engine/stockfish.js');
  } catch (error) {
    $('engine-status').textContent = `Engine unavailable: ${error.message}`;
    return;
  }
  engine = worker;
  worker.onmessage = event => {
    if (engine !== worker || review.active) return;
    for (const line of String(event.data).split(/\r?\n/)) {
      if (line.startsWith('option name UCI_Elo ')) {
        const min = Number(line.match(/\bmin (\d+)/)?.[1]);
        const max = Number(line.match(/\bmax (\d+)/)?.[1]);
        if (min && max) {
          $('elo').min = min;
          $('elo').max = max;
          $('elo').value = Math.max(min, Math.min(max, Number($('elo').value)));
          $('elo-value').textContent = $('elo').value;
        }
      }
      if (line === 'uciok') {
        engineReady = true;
        $('engine-status').textContent = 'Stockfish ready';
        requestEngineMove();
      }
      if (line.startsWith('bestmove ') && engineThinking) {
        engineThinking = false;
        const move = line.split(' ')[1];
        if (move && move !== '(none)' && engineTurn()) {
          playMove(move.slice(0, 2), move.slice(2, 4), move[4] || 'q');
        }
      }
    }
  };
  worker.onerror = () => {
    if (worker !== engine) return;
    stopEngine();
    $('engine-status').textContent = 'Stockfish worker failed to load';
  };
  worker.postMessage('uci');
}

function requestEngineMove() {
  if (review.active || !engineReady || engineThinking || !engineTurn() || game.isGameOver()) return;
  engineThinking = true;
  engine.postMessage('setoption name UCI_LimitStrength value true');
  engine.postMessage(`setoption name UCI_Elo value ${$('elo').value}`);
  engine.postMessage(`position fen ${game.fen()}`);
  engine.postMessage('go movetime 500');
}

function newGame() {
  stopEngine();
  game.reset();
  cancelPromotion();
  mode = $('mode').value;
  playerColor = $('color').value;
  orientation = mode === 'engine' ? playerColor : 'white';
  $('engine-controls').hidden = mode !== 'engine';
  $('engine-status').textContent = '';
  renderGame();
  startEngine();
}

function returnToGame() {
  review.close();
  $('engine-status').textContent = '';
  renderGame();
  startEngine();
  $('review-game').focus();
}

$('mode').onchange = newGame;
$('color').onchange = newGame;
$('elo').oninput = () => { $('elo-value').textContent = $('elo').value; };
$('new').onclick = newGame;
$('undo').onclick = () => {
  stopEngine();
  cancelPromotion();
  game.undo();
  if (mode === 'engine' && engineTurn() && game.history().length) game.undo();
  renderGame();
  startEngine();
};
$('flip').onclick = () => {
  orientation = orientation === 'white' ? 'black' : 'white';
  renderGame();
};
$('pgn').onclick = async () => {
  try {
    await navigator.clipboard.writeText(game.pgn());
    $('engine-status').textContent = 'PGN copied';
  } catch {
    $('engine-status').textContent = 'Clipboard unavailable';
  }
};
$('cancel-promotion').onclick = () => { cancelPromotion(); renderGame(); };
$('review-game').onclick = () => {
  stopEngine();
  cancelPromotion();
  board.stop();
  review.open(game, orientation);
};
newGame();
