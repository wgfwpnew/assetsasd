import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker as NodeWorker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

// The browser UI uses a small set of DOM methods. Drive that interface with the real WASM engine.
const elements = new Map();
class Element {
  children = [];
  style = {};
  attributes = {};
  classList = { add() {}, remove() {}, toggle() {} };
  textContent = '';
  tagName = 'DIV';
  offsetTop = 0;
  offsetHeight = 20;
  clientHeight = 200;
  scrollTop = 0;
  width = 600;
  height = 120;
  value = '';
  hidden = false;
  append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  focus() {}
  get lastElementChild() { return this.children.at(-1); }
  getContext() { return { fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, stroke() {} }; }
  getBoundingClientRect() { return { left: 0, width: 600 }; }
}
const $ = id => {
  if (!elements.has(id)) {
    const element = new Element();
    if (['review-inaccuracy', 'review-mistake', 'review-blunder'].includes(id)) element.append(new Element());
    elements.set(id, element);
  }
  return elements.get(id);
};
globalThis.document = {
  createElement: () => Object.assign(new Element(), { relList: { supports: () => true } }),
  getElementById: $, addEventListener() {},
};

const enginePath = fileURLToPath(new URL('../engine/stockfish.js', import.meta.url));
const workers = [];
globalThis.Worker = class {
  commands = [];
  terminated = false;
  constructor() {
    workers.push(this);
    this.worker = new NodeWorker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const fs = require('node:fs');
      const vm = require('node:vm');
      const wasm = fs.readFileSync(workerData.replace(/\\.js$/, '.wasm'));
      const location = { origin: 'https://chess.test', pathname: '/engine/stockfish.js', href: 'https://chess.test/engine/stockfish.js', hash: '' };
      const sandbox = {
        location, onmessage: null, importScripts() {},
        postMessage: line => parentPort.postMessage(line),
        fetch: async () => new Response(wasm, { headers: { 'Content-Type': 'application/wasm' } }),
        WebAssembly, Response, Request, URL, Blob, TextDecoder, TextEncoder,
        performance, setTimeout, clearTimeout, console,
      };
      sandbox.self = sandbox;
      vm.runInNewContext(fs.readFileSync(workerData, 'utf8'), sandbox);
      parentPort.on('message', data => sandbox.onmessage({ data }));
    `, { eval: true, workerData: enginePath });
    this.worker.on('message', data => this.onmessage?.({ data }));
    this.worker.on('error', error => { console.error(error.message); this.onerror?.(error); });
  }
  postMessage(command) { this.commands.push(command); this.worker.postMessage(command); }
  terminate() { this.terminated = true; this.worker.terminate(); }
};

const { Chess } = await import('../assets/chess-core.js');
const { createReview, parseEvaluation, rateMove } = await import('../assets/review.js');
const tick = () => new Promise(resolve => setTimeout(resolve, 10));
async function waitFor(predicate, timeout = 10000) {
  const end = Date.now() + timeout;
  while (!predicate() && Date.now() < end) {
    if (/failed|unavailable|timed out/i.test($('analysis-status').textContent)) break;
    await tick();
  }
  assert.ok(predicate(), `Timed out: ${$('analysis-status').textContent}`);
}

test('engine scores are normalized to White and ratings use the mover perspective', () => {
  assert.equal(parseEvaluation('info depth 8 score cp 125 pv e7e5', 'b').cp, -125);
  assert.equal(parseEvaluation('info depth 9 score mate 2 pv h4e1', 'b').mate, -2);
  assert.equal(parseEvaluation('info depth 9 score cp 30 lowerbound pv e2e4', 'w'), null);
  assert.equal(rateMove({ color: 'w', lan: 'e2e4' }, { cp: 0, best: 'e2e4' }, { cp: -25 }).label, 'Best');
  assert.equal(rateMove({ color: 'b', lan: 'e7e5' }, { cp: 0, best: 'd7d5' }, { cp: 10000 }).label, 'Blunder');
  assert.equal(rateMove({ color: 'w', lan: 'e2e4' }, { cp: 0 }, undefined), null);
});

test('review searches real positions, supports comparison and reuses completed analysis', async () => {
  const game = new Chess();
  game.loadPgn('1. f3 e5 2. g4 Qh4#');
  const finalFen = game.fen();
  const history = game.history({ verbose: true });
  const board = { set(config) { this.config = config; } };
  const review = createReview(board, () => review.close());
  try {
    review.open(game, 'white');
    assert.equal(board.config.fen, history[0].after);
    assert.equal(board.config.movable.color, undefined);
    await waitFor(() => $('analysis-status').textContent === 'Review complete');
    assert.equal($('analysis-progress').value, 5);
    assert.match($('accuracy-white').textContent, /^\d+%$/);
    assert.match($('accuracy-black').textContent, /^\d+%$/);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].commands.filter(command => command.startsWith('go ')).length, 4);
    assert.ok(workers[0].terminated);
    $('review-next').onclick();
    $('review-blunder').onclick();
    assert.equal(board.config.fen, history[2].after);
    assert.match($('review-rating').textContent, /Blunder/);
    assert.ok(Number($('review-blunder').lastElementChild.textContent) >= 1);
    assert.equal($('review-compare').hidden, false);
    $('review-compare').onclick();
    assert.equal(board.config.fen, history[2].before);
    assert.equal(board.config.drawable.autoShapes[0].brush, 'red');
    assert.equal(board.config.drawable.autoShapes[1].brush, 'green');
    $('review-last').onclick();
    assert.equal($('review-score').textContent, 'Black wins');
    assert.equal(board.config.fen, finalFen);
    $('review-flip').onclick();
    assert.equal(board.config.orientation, 'black');
    review.close();
    assert.equal(game.fen(), finalFen);
    assert.equal(review.active, false);
    review.open(game, 'white');
    assert.equal($('analysis-status').textContent, 'Review complete');
    assert.equal(workers.length, 1);
  } finally { review.close(); }
});

test('pause, resume, import, and shared-prefix analysis preserve the live game', async () => {
  const game = new Chess();
  game.loadPgn('1. e4 e5 2. Nf3 Nc6');
  const board = { set(config) { this.config = config; } };
  const review = createReview(board, () => review.close());
  try {
    review.open(game, 'white');
    const initialWorker = workers.at(-1);
    $('analysis-toggle').onclick();
    assert.ok(initialWorker.terminated);
    assert.match($('analysis-status').textContent, /Paused/);
    $('analysis-toggle').onclick();
    await waitFor(() => $('analysis-status').textContent === 'Review complete');
    assert.equal($('analysis-progress').value, 5);
    review.close();
    game.move('Bb5');
    review.open(game, 'white');
    await waitFor(() => $('analysis-status').textContent === 'Review complete');
    assert.equal(workers.at(-1).commands.filter(command => command.startsWith('go ')).length, 1);
    const liveFen = game.fen();
    $('review-pgn').value = '1. e4 this-is-invalid';
    $('review-import-form').onsubmit({ preventDefault() {} });
    assert.match($('import-error').textContent, /Could not import PGN/);
    $('review-pgn').value = '[SetUp "1"]\n[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]\n\n1... e5 2. Nf3';
    $('review-import-form').onsubmit({ preventDefault() {} });
    await waitFor(() => $('analysis-status').textContent === 'Review complete');
    assert.equal($('analysis-progress').value, 3);
    $('review-last').onclick();
    assert.notEqual(board.config.fen, liveFen);
    assert.equal($('import-error').textContent, '');
    review.close();
    assert.equal(game.fen(), liveFen);
  } finally { review.close(); }
});

test('a 40-move review uses one bounded search per position', async () => {
  const game = new Chess();
  game.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6');
  let seed = 42;
  while (game.history().length < 80 && !game.isGameOver()) {
    const moves = game.moves();
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    game.move(moves[seed % moves.length]);
  }
  assert.equal(game.history().length, 80);
  const board = { set() {} };
  const review = createReview(board, () => review.close());
  const started = performance.now();
  try {
    review.open(game, 'white');
    await waitFor(() => $('analysis-status').textContent === 'Review complete', 30000);
    const searches = workers.at(-1).commands.filter(command => command.startsWith('go '));
    assert.equal(searches.length, game.isGameOver() ? 80 : 81);
    assert.ok(searches.every(command => command === 'go movetime 120 nodes 18000 depth 15'));
    assert.equal($('analysis-progress').value, 81);
    console.log(`40-move review: ${Math.round(performance.now() - started)} ms`);
  } finally { review.close(); }
});
