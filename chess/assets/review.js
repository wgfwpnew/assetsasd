import { Chess } from './chess-core.js';

const $ = id => document.getElementById(id);
const movePattern = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const winChance = cp => 50 + 50 * Math.tanh(cp / 450);

export function parseEvaluation(line, turn) {
  if (!line.startsWith('info ') || /\b(?:upperbound|lowerbound)\b/.test(line)) return null;
  const score = line.match(/\bscore (cp|mate) (-?\d+)/);
  const pv = line.match(/\bpv (.+)$/)?.[1].trim().split(/\s+/);
  if (!score || !pv?.length || !pv.every(move => movePattern.test(move))) return null;
  const value = Number(score[2]) * (turn === 'w' ? 1 : -1);
  return score[1] === 'mate'
    ? { cp: Math.sign(value) * 10000, mate: value, pv }
    : { cp: value, pv };
}

export function rateMove(move, before, after) {
  if (!before || !after) return null;
  const loss = before.best === move.lan ? 0 : Math.max(0,
    (winChance(before.cp) - winChance(after.cp)) * (move.color === 'w' ? 1 : -1));
  const accuracy = 100 * Math.exp(-loss / 25);
  if (before.best === move.lan) return { label: 'Best', symbol: '✓', style: 'best', accuracy };
  if (loss < 2) return { label: 'Excellent', symbol: '!', style: 'best', accuracy };
  if (loss < 5) return { label: 'Good', symbol: '•', style: 'good', accuracy };
  if (loss < 10) return { label: 'Inaccuracy', symbol: '?!', style: 'inaccuracy', accuracy };
  if (loss < 20) return { label: 'Mistake', symbol: '?', style: 'mistake', accuracy };
  return { label: 'Blunder', symbol: '??', style: 'blunder', accuracy };
}

function scoreText(score) {
  if (!score) return '—';
  if (score.mate === 0) return score.cp > 0 ? 'White wins' : 'Black wins';
  if (score.mate !== undefined) return `${score.mate > 0 ? '+' : '−'}M${Math.abs(score.mate)}`;
  return `${score.cp > 0 ? '+' : ''}${(score.cp / 100).toFixed(2)}`;
}

function displayLine(fen, moves) {
  const position = new Chess(fen);
  const san = [];
  for (const move of moves.slice(0, 6)) {
    try {
      san.push(position.move({ from: move.slice(0, 2), to: move.slice(2, 4), promotion: move[4] }).san);
    } catch {
      break;
    }
  }
  return san;
}

export function createReview(board, onClose) {
  let active = false;
  let orientation = 'white';
  let positions = [];
  let results = [];
  let selection = 0;
  let comparing = false;
  let worker = null;
  let timeout;
  let searchIndex = 0;
  let candidate = null;
  let buttons = [];
  let badges = [];
  let phase = 'idle';
  const issues = { inaccuracy: [], mistake: [], blunder: [] };
  const panel = $('review-panel');
  const canvas = $('review-chart');

  function stop() {
    clearTimeout(timeout);
    worker?.terminate();
    worker = null;
  }

  function fail(message) {
    stop();
    phase = 'error';
    renderProgress(message);
  }

  function start() {
    if (worker || !active || positions.length < 2) return;
    if (positions.every((_, index) => results[index])) {
      phase = 'complete';
      renderProgress();
      return;
    }
    phase = 'loading';
    renderProgress();
    let current;
    try {
      current = new Worker('./engine/stockfish.js');
    } catch {
      fail('Engine unavailable.');
      return;
    }
    worker = current;
    timeout = setTimeout(() => fail('Engine timed out.'), 20000);
    current.onerror = () => {
      if (current === worker) fail('Engine failed to load.');
    };
    current.onmessage = event => {
      if (worker !== current) return;
      for (const line of String(event.data).split(/\r?\n/)) {
        if (worker !== current) break;
        if (line === 'uciok') {
          current.postMessage('setoption name Hash value 16');
          current.postMessage('setoption name UCI_LimitStrength value false');
          current.postMessage('isready');
        } else if (line === 'readyok') {
          phase = 'running';
          searchIndex = 0;
          searchNext();
        } else if (phase === 'running') {
          const evaluation = parseEvaluation(line, positions[searchIndex].turn);
          if (evaluation) candidate = evaluation;
          if (line.startsWith('bestmove ')) {
            const best = line.split(/\s+/)[1];
            if (!candidate || !movePattern.test(best)) {
              fail('Analysis could not finish this position.');
              break;
            }
            results[searchIndex] = {
              ...candidate, best,
              pv: candidate.pv[0] === best ? candidate.pv : [best],
            };
            renderProgress();
            if (searchIndex === selection || searchIndex === selection - 1) renderPosition();
            searchNext();
          }
        }
      }
    };
    current.postMessage('uci');
  }

  function searchNext() {
    clearTimeout(timeout);
    while (searchIndex < positions.length && results[searchIndex]) searchIndex++;
    if (searchIndex === positions.length) {
      stop();
      phase = 'complete';
      renderProgress();
      return;
    }
    candidate = null;
    // Send the actual move history so the engine can recognize repetitions.
    const moves = positions.slice(1, searchIndex + 1).map(position => position.move.lan).join(' ');
    worker.postMessage(`position fen ${positions[0].fen}${moves ? ` moves ${moves}` : ''}`);
    // shortcut: bounded fast search is approximate, increase the budget for deeper tactical review.
    worker.postMessage('go movetime 120 nodes 18000 depth 15');
    timeout = setTimeout(() => fail('Analysis timed out.'), 10000);
  }

  function setGame(game) {
    const history = game.history({ verbose: true });
    const initial = history[0]?.before || game.fen();
    if (history.some(move => !movePattern.test(move.lan))) throw new Error('The PGN includes an unsupported move.');
    const first = new Chess(initial);
    const next = [{ fen: initial, turn: first.turn(), check: first.isCheck() }];
    for (const move of history) {
      next.push({ fen: move.after, turn: move.color === 'w' ? 'b' : 'w', check: /[+#]$/.test(move.san), move });
    }
    stop();
    // Keep evaluations for the shared game prefix, even across pause, undo, or resumed play.
    let common = 0;
    while (common < positions.length && common < next.length &&
      positions[common].fen === next[common].fen && positions[common].move?.lan === next[common].move?.lan) common++;
    results.length = Math.min(results.length, common);
    if (positions.length !== next.length && results[common - 1]?.terminal) results.length = common - 1;
    positions = next;
    const last = positions.length - 1;
    if (game.isGameOver()) {
      results[last] = game.isCheckmate()
        ? { cp: game.turn() === 'w' ? -10000 : 10000, mate: 0, pv: [], terminal: true }
        : { cp: 0, pv: [], terminal: true };
    }
    phase = 'idle';
    selection = history.length ? 1 : 0;
    comparing = false;
    $('review-empty').hidden = history.length > 0;
    $('review-content').hidden = history.length === 0;
    $('review-eval').hidden = history.length === 0;
    renderMoves();
    renderPosition();
    if (history.length) start();
  }

  function renderMoves() {
    $('review-moves').replaceChildren();
    buttons = [];
    badges = [];
    let row;
    for (let i = 1; i < positions.length; i++) {
      const move = positions[i].move;
      if (!row || move.color === 'w') {
        row = document.createElement('div');
        row.className = 'move-row review-move-row';
        const number = document.createElement('span');
        number.textContent = `${move.before.split(' ')[5]}.`;
        row.append(number);
        if (move.color === 'b') row.append(document.createElement('span'));
        $('review-moves').append(row);
      }
      const button = document.createElement('button');
      button.type = 'button';
      const san = document.createElement('span');
      san.textContent = move.san;
      const badge = document.createElement('span');
      badge.className = 'review-badge';
      button.append(san, badge);
      button.onclick = () => select(i);
      row.append(button);
      buttons[i] = button;
      badges[i] = badge;
    }
  }

  function renderProgress(message = '') {
    const totals = { w: 0, b: 0 };
    const counts = { w: 0, b: 0 };
    for (const moves of Object.values(issues)) moves.length = 0;
    for (let i = 1; i < positions.length; i++) {
      const move = positions[i].move;
      const rating = rateMove(move, results[i - 1], results[i]);
      if (!rating) continue;
      totals[move.color] += rating.accuracy;
      counts[move.color]++;
      issues[rating.style]?.push(i);
      if (badges[i].textContent !== rating.symbol) {
        badges[i].textContent = rating.symbol;
        badges[i].className = `review-badge ${rating.style}`;
        buttons[i].setAttribute('aria-label', `${move.san}, ${rating.label}`);
      }
    }
    $('accuracy-white').textContent = counts.w ? `${Math.round(totals.w / counts.w)}%` : '—';
    $('accuracy-black').textContent = counts.b ? `${Math.round(totals.b / counts.b)}%` : '—';
    for (const [style, moves] of Object.entries(issues)) {
      const button = $(`review-${style}`);
      button.disabled = moves.length === 0;
      button.lastElementChild.textContent = moves.length;
    }
    const count = results.filter(Boolean).length;
    $('analysis-progress').max = positions.length;
    $('analysis-progress').value = count;
    $('analysis-status').textContent = message || (phase === 'loading' ? 'Loading Stockfish…' :
      phase === 'running' ? `Analyzing ${count}/${positions.length}` :
        phase === 'complete' ? 'Review complete' : `Paused · ${count}/${positions.length}`);
    $('analysis-toggle').hidden = phase === 'complete';
    $('analysis-toggle').textContent = worker || phase === 'loading' ? 'Pause' : phase === 'error' ? 'Retry' : 'Resume';
    drawChart();
  }

  function drawChart() {
    const context = canvas.getContext('2d');
    if (!context || positions.length < 2) return;
    const { width, height } = canvas;
    const x = i => i * width / (positions.length - 1);
    const y = score => height * (1 - winChance(score.cp) / 100);
    context.fillStyle = '#24282b';
    context.fillRect(0, 0, width, height);
    context.fillStyle = '#33393b';
    context.fillRect(0, 0, width, height / 2);
    context.fillStyle = '#69706d';
    context.fillRect(0, height / 2, width, 1);
    const end = positions.findIndex((_, i) => !results[i]);
    const count = end === -1 ? positions.length : end;
    if (count) {
      context.beginPath();
      context.moveTo(0, height);
      for (let i = 0; i < count; i++) context.lineTo(x(i), y(results[i]));
      context.lineTo(x(count - 1), height);
      context.closePath();
      context.fillStyle = '#b2bcb233';
      context.fill();
      context.beginPath();
      context.moveTo(0, y(results[0]));
      for (let i = 1; i < count; i++) context.lineTo(x(i), y(results[i]));
      context.strokeStyle = '#d4dfd1';
      context.lineWidth = 3;
      context.stroke();
    }
    context.fillStyle = '#85c36d';
    context.fillRect(Math.max(0, Math.min(width - 3, x(selection) - 1)), 0, 3, height);
  }

  function renderPosition() {
    const position = positions[selection];
    if (!position) return;
    const move = position.move;
    const suggestedIndex = Math.max(0, selection - 1);
    const suggestion = results[suggestedIndex];
    const shownIndex = comparing ? suggestedIndex : selection;
    const shown = positions[shownIndex];
    const score = results[shownIndex];
    const turn = shown.turn === 'w' ? 'white' : 'black';
    const arrows = [];
    if ((comparing || !move) && suggestion?.best) {
      if (comparing && suggestion.best !== move.lan) arrows.push({ orig: move.from, dest: move.to, brush: 'red' });
      arrows.push({ orig: suggestion.best.slice(0, 2), dest: suggestion.best.slice(2, 4), brush: 'green' });
    }
    board.set({
      fen: shown.fen, orientation, turnColor: turn,
      movable: { color: undefined, dests: new Map() },
      draggable: { enabled: false }, selectable: { enabled: false },
      premovable: { enabled: false }, drawable: { enabled: false, autoShapes: arrows },
      lastMove: shown.move ? [shown.move.from, shown.move.to] : undefined,
      check: shown.check ? turn : false,
    });
    $('eval-white').style.height = `${score ? winChance(score.cp) : 50}%`;
    $('review-eval').classList.toggle('flipped', orientation === 'black');
    const rating = move && rateMove(move, results[selection - 1], results[selection]);
    const title = move ? `${move.before.split(' ')[5]}${move.color === 'w' ? '.' : '…'} ${move.san}` : 'Starting position';
    $('review-position').textContent = comparing ? `Before ${title}` : title;
    $('review-score').textContent = scoreText(score);
    $('review-rating').textContent = rating ? `${rating.symbol} ${rating.label}` : move ? 'Awaiting analysis' : '';
    $('review-rating').className = rating ? `rating ${rating.style}` : 'rating';
    $('review-change').textContent = rating ? `Evaluation: ${scoreText(results[selection - 1])} → ${scoreText(results[selection])}` : '';
    const line = suggestion?.best ? displayLine(positions[suggestedIndex].fen, suggestion.pv) : [];
    $('review-best').textContent = line.length ? `Best move: ${line[0]}` : '';
    $('review-line').textContent = line.length > 1 ? `Engine line: ${line.join(' ')}` : '';
    $('review-compare').hidden = !move || !line.length || suggestion.best === move.lan;
    $('review-compare').textContent = comparing ? 'Show played move' : 'Compare moves';
    $('review-compare').setAttribute('aria-pressed', String(comparing));
    $('review-first').disabled = $('review-prev').disabled = selection === 0;
    $('review-last').disabled = $('review-next').disabled = selection === positions.length - 1;
    drawChart();
  }

  function select(index) {
    buttons[selection]?.classList.remove('selected');
    buttons[selection]?.removeAttribute('aria-current');
    selection = Math.max(0, Math.min(positions.length - 1, index));
    comparing = false;
    const button = buttons[selection];
    if (button) {
      button.classList.add('selected');
      button.setAttribute('aria-current', 'step');
      const list = $('review-moves');
      const row = button.parentElement;
      if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
      else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
      }
    } else $('review-moves').scrollTop = 0;
    renderPosition();
  }

  for (const [style, moves] of Object.entries(issues)) {
    $(`review-${style}`).onclick = () => {
      if (moves.length) select(moves.find(index => index > selection) ?? moves[0]);
    };
  }
  $('review-close').onclick = onClose;
  $('review-first').onclick = () => select(0);
  $('review-prev').onclick = () => select(selection - 1);
  $('review-next').onclick = () => select(selection + 1);
  $('review-last').onclick = () => select(positions.length - 1);
  $('review-flip').onclick = () => {
    orientation = orientation === 'white' ? 'black' : 'white';
    renderPosition();
  };
  $('review-compare').onclick = () => { comparing = !comparing; renderPosition(); };
  $('analysis-toggle').onclick = () => {
    if (worker) {
      stop();
      phase = 'paused';
      renderProgress();
    } else start();
  };
  canvas.onclick = event => {
    const rect = canvas.getBoundingClientRect();
    select(Math.round((event.clientX - rect.left) / rect.width * (positions.length - 1)));
  };
  document.addEventListener('keydown', event => {
    if (!active || positions.length < 2 || event.altKey || event.ctrlKey || event.metaKey ||
      /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) || event.target.isContentEditable) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      select(selection + (event.key === 'ArrowLeft' ? -1 : 1));
    }
  });
  $('review-import-form').onsubmit = event => {
    event.preventDefault();
    try {
      const game = new Chess();
      game.loadPgn($('review-pgn').value);
      if (!game.history().length) throw new Error('Enter a PGN containing at least one move.');
      setGame(game);
      select(selection);
      $('review-import').open = false;
      $('import-error').textContent = '';
      $('review-close').focus();
    } catch (error) {
      $('import-error').textContent = `Could not import PGN. ${error.message}`;
    }
  };

  return {
    get active() { return active; },
    open(game, color) {
      active = true;
      orientation = color;
      $('play-panel').hidden = true;
      panel.hidden = false;
      $('app').classList.add('reviewing');
      setGame(game);
      select(selection);
      $('review-close').focus();
    },
    close() {
      active = false;
      stop();
      panel.hidden = true;
      $('review-eval').hidden = true;
      $('play-panel').hidden = false;
      $('app').classList.remove('reviewing');
    },
  };
}
