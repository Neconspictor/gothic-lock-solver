// UI controller for the visual lock board.
//
// The board mirrors the in-game chest lock: a vertical stack of disks (disk 1
// at the bottom, the plate the player faces first). Each disk is a numbered
// strip (1..7, left→right) that slides behind a fixed centre bolt; the number
// under the bolt is its position, and the lock opens when every disk reads 4.
// Turning a disk forward is the "A" move (the disk slides left, like in-game);
// it advances the disk itself and, via couplings, can drag other disks one step
// the same (+) or opposite (-) way.
//
// Three modes share the one board:
//   "setup"    - slide each disk alone to match the lock you see; set couplings
//   "play"     - turn disks (couplings apply, illegal turns blocked) to solve
//                it by hand; "Hint" asks the solver for the next optimal move
//   "playback" - step through the solver's optimal solution while it animates
//
// The board is the source of truth; the Advanced textarea is generated from it
// and can be edited back into it. The actual search runs in a Web Worker (see
// worker.js / solver.js); we only feed it the generated text definition.

const MIN_POS = 1;
const MAX_POS = 7;
const GOAL = 4;
const MIN_DISKS = 1;
const MAX_DISKS = 10;

// --- DOM ------------------------------------------------------------------

const board = document.getElementById("board");
const boardHint = document.getElementById("boardHint");

const setupTab = document.getElementById("setupTab");
const solveTab = document.getElementById("solveTab");
const playTab = document.getElementById("playTab");

const setupTools = document.querySelector(".setup-tools");
const playTools = document.querySelector(".play-tools");

const addDiskButton = document.getElementById("addDiskButton");
const removeDiskButton = document.getElementById("removeDiskButton");
const diskCount = document.getElementById("diskCount");

const hintButton = document.getElementById("hintButton");
const resetPlayButton = document.getElementById("resetPlayButton");
const moveCounter = document.getElementById("moveCounter");

const linkPanel = document.getElementById("linkPanel");
const linkDriver = document.getElementById("linkDriver");
const linkTargets = document.getElementById("linkTargets");

const solvedBanner = document.getElementById("solvedBanner");

const cancelButton = document.getElementById("cancelButton");

const progress = document.getElementById("progress");
const progressBar = document.getElementById("progressBar");

const stepNav = document.getElementById("stepNav");
const prevStepButton = document.getElementById("prevStepButton");
const nextStepButton = document.getElementById("nextStepButton");
const resetStepButton = document.getElementById("resetStepButton");
const stepStatus = document.getElementById("stepStatus");

const output = document.getElementById("output");

const inputArea = document.getElementById("input");
const applyTextButton = document.getElementById("applyTextButton");
const applyStatus = document.getElementById("applyStatus");

// --- Model ----------------------------------------------------------------

// `start` holds the positions as set up (the lock as you found it). `link` is
// an n x n matrix of -1/0/1: link[i][j] is how a forward turn of disk i moves
// disk j (the self term link[i][i] is implicit +1, never stored). `live` is the
// working copy you turn in play mode.
let n = 5;
let start = [4, 4, 7, 7, 7];
let link = [];

let live = [];
let moveCount = 0;

let mode = "setup";        // "setup" | "play" | "playback"
let selected = 0;          // selected rod index (W/S / click)
let driver = 0;            // disk whose links are being edited

// One { rod, track, strip, cells } per disk, refreshed when the board rebuilds.
let rodEls = [];

// Solver/playback state.
let worker = null;
let startTime = 0;
let pendingKind = null;    // "solve" | "hint" — how to handle the next result

let playStates = [];       // full position arrays: start, after move 1, ...
let playMoves = [];        // per individual move: { disk (0-based), direction }
let stepRanges = [];       // per displayed line: { start, end } move numbers
let stepDisks = [];        // per displayed line: disk index that moved
let stepElements = [];
let startStepEl = null;    // the "step 0" start-position line
let currentStep = 0;       // 0 = start position, 1..N = after that displayed line
let totalMoves = 0;

// While a step plays out, `animMove` is the individual move number currently
// shown (overriding the step's end position) and `animDisk` the disk it rings.
let playbackTimer = null;
let animMove = null;
let animDisk = -1;
const STEP_DELAY = 320;    // ms between individual moves (just over the slide)

// Seed an all-zero link matrix matching the default `link` couplings below.
function blankLinks(count) {
    return Array.from({ length: count }, () => new Array(count).fill(0));
}

link = blankLinks(n);
// Default example couplings: 1 -> 2-,3-,5-  2 -> 1-  3 -> 2-  4 -> 1+,2+,3+  5 -> 2-,3+
[[0, [[1, -1], [2, -1], [4, -1]]],
 [1, [[0, -1]]],
 [2, [[1, -1]]],
 [3, [[0, 1], [1, 1], [2, 1]]],
 [4, [[1, -1], [2, 1]]]
].forEach(([i, ts]) => ts.forEach(([j, v]) => { link[i][j] = v; }));

// --- Lock mechanics -------------------------------------------------------

function clampDisks() {
    if (selected >= n) selected = n - 1;
    if (selected < 0) selected = 0;
    if (driver >= n) driver = n - 1;
    if (driver < 0) driver = 0;
}

// Deltas applied to every disk when disk `i` is turned one step in `dir`
// (+1 = forward / A, -1 = backward / D): its own move plus its couplings.
function turnDeltas(i, dir) {
    const deltas = new Array(n).fill(0);
    deltas[i] = dir;
    for (let j = 0; j < n; j++) {
        if (j !== i && link[i][j] !== 0) {
            deltas[j] = dir * link[i][j];
        }
    }
    return deltas;
}

// Apply a turn to a copy of `positions`. Returns the new array, or null if any
// affected disk would leave the legal 1..7 range (an illegal, blocked move).
function applyTurn(positions, i, dir) {
    const deltas = turnDeltas(i, dir);
    const next = positions.slice();
    for (let j = 0; j < n; j++) {
        next[j] += deltas[j];
        if (next[j] < MIN_POS || next[j] > MAX_POS) {
            return null;
        }
    }
    return next;
}

function isSolved(positions) {
    return positions.every((p) => p === GOAL);
}

// The disk is drawn as a numbered strip (1..7 left→right) that slides behind a
// fixed centre bolt; the number sitting under the bolt is the current position.
//
// numLeft(p) is where number p sits along the strip, as a percentage of the
// strip width, inset by EDGE_PAD so the end numbers aren't clipped at the track
// edges. stripShift(pos) is the translateX (same %) that slides number `pos`
// under the centre bolt (50%). Raising the position slides the strip left —
// exactly like turning the disk left (A) in-game.
const EDGE_PAD = 8;

function numLeft(p) {
    return EDGE_PAD + ((p - MIN_POS) / (MAX_POS - MIN_POS)) * (100 - 2 * EDGE_PAD);
}

function stripShift(pos) {
    return 50 - numLeft(pos);
}

// Positions currently shown on the board, by mode.
function displayPositions() {
    if (mode === "play") return live;
    if (mode === "playback") {
        if (animMove != null) return playStates[animMove] || playStates[0] || start;
        const range = stepRanges[currentStep - 1];
        return playStates[range ? range.end : 0] || playStates[0] || start;
    }
    return start;
}

// --- Board rendering ------------------------------------------------------

// Rebuild the rod DOM (needed when disk count, mode, or link editing changes),
// then paint disk positions/state on top.
function renderBoard() {

    clampDisks();
    board.replaceChildren();
    rodEls = [];

    for (let i = 0; i < n; i++) {

        const rod = document.createElement("div");
        rod.className = "rod";
        rod.dataset.i = i;

        // A fixed gutter label keeps the disk's number visible — the strip now
        // shows positions, not the disk id.
        const id = document.createElement("div");
        id.className = "disk-id";
        id.textContent = String(i + 1);

        // D (backward) slides the disk right toward 1; A (forward) slides it
        // left toward 7 — the same direction the keys turn the disk in-game.
        const turnD = document.createElement("button");
        turnD.className = "turn";
        turnD.textContent = "D";
        turnD.title = "Turn disk " + (i + 1) + " backward — disk slides right (key D)";
        turnD.addEventListener("click", (e) => { e.stopPropagation(); turn(i, -1); });

        const track = document.createElement("div");
        track.className = "track";

        // The sliding strip carries the numbers 1..7; JS translates it so the
        // current position lands under the bolt.
        const strip = document.createElement("div");
        strip.className = "disk";

        const cells = [];
        for (let p = MIN_POS; p <= MAX_POS; p++) {
            const num = document.createElement("div");
            num.className = "num";
            num.style.left = numLeft(p) + "%";
            num.textContent = String(p);
            strip.appendChild(num);
            cells.push(num);
        }
        track.appendChild(strip);

        // The fixed centre bolt every disk's number must line up under.
        const bolt = document.createElement("div");
        bolt.className = "bolt";
        track.appendChild(bolt);

        const turnA = document.createElement("button");
        turnA.className = "turn";
        turnA.textContent = "A";
        turnA.title = "Turn disk " + (i + 1) + " forward — disk slides left (key A)";
        turnA.addEventListener("click", (e) => { e.stopPropagation(); turn(i, 1); });

        rod.append(id, turnA, track, turnD);

        // Selecting a rod: click anywhere on it (used by keyboard A/D/W/S too).
        rod.addEventListener("click", () => selectRod(i));

        // In set-up each rod carries its coupling control (how this disk reacts
        // to the driver's turn) alongside a per-rod remove.
        if (mode === "setup") {
            rod.appendChild(makeCouplingControl(i));

            const remove = document.createElement("button");
            remove.className = "remove";
            remove.textContent = "✕";
            remove.title = "Remove disk " + (i + 1);
            remove.disabled = n <= MIN_DISKS;
            remove.addEventListener("click", (e) => { e.stopPropagation(); removeDisk(i); });
            rod.appendChild(remove);
        }

        board.appendChild(rod);
        rodEls.push({ rod, track, strip, cells, turnA, turnD });
    }

    paint();
}

// The trailing widget on each rod while editing links: the driver row is
// labelled, every other row shows a clickable none/same/opposite chip.
function makeCouplingControl(i) {

    if (i === driver) {
        const tag = document.createElement("div");
        tag.className = "driver-tag";
        tag.textContent = "turning ▸";
        return tag;
    }

    const chip = document.createElement("button");
    chip.addEventListener("click", (e) => {
        e.stopPropagation();
        cycleLink(i);
    });
    styleCoupling(chip, link[driver][i]);
    return chip;
}

function styleCoupling(chip, value) {
    chip.className =
        "coupling" + (value > 0 ? " same" : value < 0 ? " opp" : "");
    chip.textContent =
        value > 0 ? "same way" : value < 0 ? "opposite" : "no link";
}

// Slide each disk so its current position sits under the bolt, and highlight
// that number. No DOM rebuild, so the strips animate via the CSS transform
// transition.
function paint() {

    const positions = displayPositions();

    // The blue ring marks the picked disk in set-up/play, and during playback
    // the disk the current move (or step) acts on.
    let ringDisk;
    if (mode === "playback") {
        ringDisk = animMove != null
            ? animDisk
            : (currentStep > 0 ? stepDisks[currentStep - 1] : -1);
    } else {
        ringDisk = selected;
    }

    rodEls.forEach(({ rod, track, strip, cells }, i) => {

        const pos = positions[i];
        strip.style.transform = "translateX(" + stripShift(pos) + "%)";

        cells.forEach((cell, idx) => {
            const p = idx + 1;
            cell.classList.toggle("current", p === pos);
            cell.classList.toggle("home", p === pos && pos === GOAL);
        });

        track.classList.toggle("open", pos === GOAL);
        rod.classList.toggle("selected", i === ringDisk);
    });

    updateMoveCounter();
    updateSolvedBanner();
}

function selectRod(i) {
    selected = Math.max(0, Math.min(n - 1, i));

    // In set-up the selected disk is the one whose couplings are being edited,
    // so picking a rod also retargets the "Turning disk" driver.
    if (mode === "setup") {
        driver = selected;
        linkDriver.value = String(driver);
        renderBoard();        // coupling chips are relative to the driver
        renderLinkTargets();
        return;
    }

    if (mode !== "playback") paint();
}

// --- Turning / moving -----------------------------------------------------

// A single turn of disk `i`. In set-up the disk moves alone (we're recording
// the lock's current state); in play the couplings apply and illegal moves are
// blocked. Ignored entirely during playback.
function turn(i, dir) {

    if (mode === "playback") return;

    if (mode === "setup") {
        const pos = start[i] + dir;
        if (pos < MIN_POS || pos > MAX_POS) {
            shake(i);
            return;
        }
        start[i] = pos;
        selected = i;
        paint();
        syncText();
        return;
    }

    // Play mode.
    const next = applyTurn(live, i, dir);
    if (next === null) {
        shake(i);
        return;
    }
    live = next;
    moveCount += 1;
    selected = i;
    clearSolution();
    paint();
}

// Yellow attention blink on a disk's track plus the exact key to press
// (A for a forward/left turn, D for backward/right). Shared by the Hint button
// and the optimal-solution step rows. Only one flash runs at a time.
let flashTimer = null;
function flashMove(i, direction, includeTrack = true) {
    const rodEl = rodEls[i];
    if (!rodEl) return;

    if (flashTimer) clearTimeout(flashTimer);
    rodEls.forEach(({ track, turnA, turnD }) => {
        [track, turnA, turnD].forEach((el) => el && el.classList.remove("flash"));
    });

    const key = direction > 0 ? rodEl.turnA : rodEl.turnD;
    const flashed = includeTrack ? [rodEl.track, key] : [key];
    flashed.forEach((el) => {
        if (!el) return;
        void el.offsetWidth;   // restart the animation if it was mid-flight
        el.classList.add("flash");
    });
    flashTimer = setTimeout(() => {
        flashed.forEach((el) => el && el.classList.remove("flash"));
        flashTimer = null;
    }, 1200);
}

// Brief shake to signal a blocked move at a disk's travel limit.
function shake(i) {
    const track = rodEls[i] && rodEls[i].track;
    if (!track) return;
    track.animate(
        [{ transform: "translateX(0)" },
         { transform: "translateX(-4px)" },
         { transform: "translateX(4px)" },
         { transform: "translateX(0)" }],
        { duration: 180 }
    );
}

function updateMoveCounter() {
    if (mode !== "play") {
        moveCounter.textContent = "";
        return;
    }
    moveCounter.textContent =
        moveCount === 1 ? "1 move" : moveCount + " moves";
}

function updateSolvedBanner() {
    // The lock is open when every shown disk reads 4 — true at the end of a
    // hand-played solve and at the last step of solution playback.
    let solved = false;
    let moves = 0;
    if (mode === "play") {
        solved = isSolved(live);
        moves = moveCount;
    } else if (mode === "playback") {
        solved = isSolved(displayPositions());
        const range = stepRanges[currentStep - 1];
        moves = range ? range.end : 0;
    }

    solvedBanner.hidden = !solved;
    if (solved) {
        solvedBanner.textContent =
            "🔓 Opened in " + moves +
            (moves === 1 ? " move!" : " moves!");
    }
}

// --- Disks: add / remove --------------------------------------------------

function addDisk() {
    if (n >= MAX_DISKS) return;

    start.push(GOAL);
    link.forEach((row) => row.push(0));
    link.push(new Array(n + 1).fill(0));
    n += 1;

    refreshDiskUi();
}

function removeDisk(i) {
    if (n <= MIN_DISKS) return;

    start.splice(i, 1);
    link.splice(i, 1);
    link.forEach((row) => row.splice(i, 1));
    n -= 1;

    refreshDiskUi();
}

// Shared follow-up after the disk count changes: keep selections in range,
// rebuild the driver dropdown + board, and resync the text.
function refreshDiskUi() {
    clampDisks();
    diskCount.textContent = n + (n === 1 ? " disk" : " disks");
    rebuildDriverOptions();
    renderBoard();
    if (mode === "setup") renderLinkTargets();
    syncText();
}

// --- Link editing ---------------------------------------------------------

function cycleLink(j) {
    // none -> same (+1) -> opposite (-1) -> none
    const current = link[driver][j];
    link[driver][j] = current === 0 ? 1 : current === 1 ? -1 : 0;
    renderBoard();
    renderLinkTargets();
    syncText();
}

function rebuildDriverOptions() {
    linkDriver.replaceChildren();
    for (let i = 0; i < n; i++) {
        const opt = document.createElement("option");
        opt.value = String(i);
        opt.textContent = "disk " + (i + 1);
        linkDriver.appendChild(opt);
    }
    linkDriver.value = String(driver);
}

// The link panel's target chips (mirrors the per-rod chips, kept for a compact
// all-in-one-place editor).
function renderLinkTargets() {

    linkTargets.replaceChildren();

    for (let j = 0; j < n; j++) {
        if (j === driver) continue;

        const chip = document.createElement("div");
        const value = link[driver][j];
        chip.className =
            "link-target" + (value > 0 ? " same" : value < 0 ? " opp" : "");
        chip.textContent =
            "disk " + (j + 1) + " · " +
            (value > 0 ? "same way" : value < 0 ? "opposite" : "no link");
        chip.addEventListener("click", () => cycleLink(j));
        linkTargets.appendChild(chip);
    }
}

// --- Mode switching -------------------------------------------------------

function setMode(next) {

    // Leaving the solve view abandons any in-flight search and stops playback.
    if (mode === "playback" && next !== "playback") {
        stopWorker();
        stopPlayback();
        setSolving(false);
        progress.textContent = "";
    }

    mode = next;
    board.dataset.mode = next;

    // The "Solve optimally" tab owns the playback view.
    setupTab.classList.toggle("active", next === "setup");
    solveTab.classList.toggle("active", next === "playback");
    playTab.classList.toggle("active", next === "play");

    setupTools.hidden = next !== "setup";
    playTools.hidden = next !== "play";
    linkPanel.hidden = next !== "setup";

    if (next === "play") {
        live = start.slice();
        moveCount = 0;
        clearSolution();
    }

    if (next === "playback") {
        // Playback is driven by the step controls; board follows currentStep.
    } else {
        stepNav.hidden = true;
    }

    boardHint.textContent =
        next === "setup"
            ? "Slide each disk so its in-game number shows under the centre bolt · A/D or ←/→ to slide · W/S to pick a disk"
        : next === "play"
            ? "Slide the disks so every one reads 4 under the bolt · couplings drag the others · W/S picks a disk, A/D turns it"
            : "Stepping through the optimal solution";

    renderBoard();
}

// --- Solution playback ----------------------------------------------------

function clearSolution() {
    stopPlayback();
    output.replaceChildren();
    stepNav.hidden = true;
    stepElements = [];
    startStepEl = null;
    stepRanges = [];
    stepDisks = [];
    playStates = [];
    playMoves = [];
    currentStep = 0;
    totalMoves = 0;
}

function renderResult(result, fromPositions) {

    clearSolution();

    if (result === null) {
        output.textContent = "Lock is not solvable.";
        return;
    }

    if (result.moves.length === 0) {
        output.textContent = "Already solved — every disk is on the centre line.";
        return;
    }

    // Pre-compute the board state after every move so playback can animate.
    playStates = [fromPositions.slice()];
    playMoves = result.moves.map((m) => ({ disk: m.disk - 1, direction: m.direction }));
    let cur = fromPositions.slice();
    for (const move of result.moves) {
        cur = applyTurn(cur, move.disk - 1, move.direction);
        playStates.push(cur.slice());
    }

    // Collapse consecutive moves on the same disk + direction into one line.
    const steps = [];
    result.moves.forEach((move) => {
        const last = steps[steps.length - 1];
        if (last && last.disk === move.disk && last.direction === move.direction) {
            last.count += 1;
        } else {
            steps.push({ disk: move.disk, direction: move.direction, count: 1 });
        }
    });

    let moveNumber = 1;
    steps.forEach((step) => {
        step.start = moveNumber;
        step.end = moveNumber + step.count - 1;
        step.label =
            step.count > 1 ? step.start + ". - " + step.end + "." : step.start + ".";
        moveNumber = step.end + 1;
    });

    const labelWidth = steps.reduce((m, s) => Math.max(m, s.label.length), 0);
    const diskWidth = steps.reduce((m, s) => Math.max(m, String(s.disk).length), 0);
    const wordWidth = Math.max("left".length, "right".length);

    const header = document.createElement("div");
    header.className = "result-header";
    header.textContent = "Optimal solution (" + result.moves.length + " moves)";
    output.appendChild(header);

    totalMoves = result.moves.length;
    stepRanges = steps.map((s) => ({ start: s.start, end: s.end }));
    stepDisks = steps.map((s) => s.disk - 1);

    // Step 0: the starting layout, before any move.
    startStepEl = document.createElement("div");
    startStepEl.className = "step start-step";
    startStepEl.textContent = "0.".padEnd(labelWidth) + " Start position";
    startStepEl.addEventListener("click", () => goToStep(0, false));
    output.appendChild(startStepEl);

    stepElements = steps.map((step, index) => {

        const word = step.direction > 0 ? "left" : "right";
        const letter = step.direction > 0 ? "(A)" : "(D)";

        const line = document.createElement("div");
        line.className = "step";
        line.textContent =
            step.label.padEnd(labelWidth) +
            " Disk " + String(step.disk).padStart(diskWidth) + ": " +
            word.padEnd(wordWidth) + " " + letter +
            (step.count > 1 ? " (" + step.count + "x)" : "");

        line.addEventListener("click", () => playStep(index));
        output.appendChild(line);
        return line;
    });

    setMode("playback");
    stepNav.hidden = false;
    goToStep(0);
}

function updateStepUi() {

    if (startStepEl) {
        startStepEl.classList.toggle("current", currentStep === 0);
    }

    stepElements.forEach((el, index) => {
        el.classList.toggle("current", index + 1 === currentStep);
    });

    prevStepButton.disabled = currentStep <= 0;
    nextStepButton.disabled = currentStep >= stepElements.length;

    if (currentStep === 0) {
        stepStatus.textContent = "Start position (0 of " + totalMoves + ")";
        return;
    }

    const range = stepRanges[currentStep - 1];
    const label =
        range && range.end > range.start
            ? range.start + "-" + range.end
            : String(range ? range.start : currentStep);

    stepStatus.textContent = "Move " + label + " of " + totalMoves;
}

// The cumulative move number a displayed step settles on (0 for the start).
function stepEndMove(step) {
    if (step <= 0) return 0;
    const range = stepRanges[step - 1];
    return range ? range.end : 0;
}

function stopPlayback() {
    if (playbackTimer) {
        clearTimeout(playbackTimer);
        playbackTimer = null;
    }
    animMove = null;
    animDisk = -1;
}

// Walk the board from one move number to another one slide at a time, so a
// collapsed step (e.g. "18.-20. … (3x)") plays out each of its moves instead
// of jumping straight to the end. Flashes the pressed key per move.
function animateMoves(fromMove, toMove) {
    stopPlayback();

    if (fromMove === toMove) {
        paint();
        return;
    }

    const dir = toMove > fromMove ? 1 : -1;
    const seq = [];
    for (let m = fromMove + dir; ; m += dir) {
        seq.push(m);
        if (m === toMove) break;
    }

    let idx = 0;
    const tick = () => {
        const m = seq[idx];
        animMove = m;

        // The move that produced state m: applied going forward, reversed back.
        const moved = dir > 0 ? playMoves[m - 1] : playMoves[m];
        animDisk = moved ? moved.disk : -1;
        paint();
        if (moved) {
            flashMove(moved.disk, dir > 0 ? moved.direction : -moved.direction, false);
        }

        idx++;
        if (idx < seq.length) {
            playbackTimer = setTimeout(tick, STEP_DELAY);
        } else {
            // Settle on the target step's canonical position and highlight.
            stopPlayback();
            paint();
        }
    };
    tick();
}

// Snap the board to its current state with no sliding animation.
function paintInstant() {
    board.classList.add("no-anim");
    paint();
    void board.offsetWidth;   // commit the transforms before re-enabling slides
    board.classList.remove("no-anim");
}

function scrollStepIntoView() {
    const active =
        currentStep === 0 ? startStepEl : stepElements[currentStep - 1];
    if (active) active.scrollIntoView({ block: "nearest" });
}

// Click a step row: play exactly that line's moves. We snap to the line's
// starting position (no slide) and then animate its own moves, so a "(3x)"
// line shows three slides rather than a single jump — wherever we clicked from.
function playStep(index) {
    stopPlayback();
    currentStep = index + 1;
    updateStepUi();

    const startMove = stepEndMove(index);   // state just before this line's moves
    animMove = startMove;
    paintInstant();
    animMove = null;

    animateMoves(startMove, stepEndMove(currentStep));
    scrollStepIntoView();
}

function goToStep(step, animate = true) {
    const target = Math.max(0, Math.min(stepElements.length, step));
    const fromMove = animMove != null ? animMove : stepEndMove(currentStep);
    currentStep = target;
    updateStepUi();

    if (animate) {
        animateMoves(fromMove, stepEndMove(currentStep));
    } else {
        stopPlayback();
        paint();
    }

    scrollStepIntoView();
}

// --- Worker / solving -----------------------------------------------------

function formatNumber(x) {
    return x.toLocaleString();
}

function elapsedSeconds() {
    return ((Date.now() - startTime) / 1000).toFixed(1);
}

function setSolving(isSolving) {
    cancelButton.hidden = !isSolving;
    hintButton.disabled = isSolving;
    progressBar.classList.toggle("active", isSolving);
}

function stopWorker() {
    if (worker) {
        worker.terminate();
        worker = null;
    }
}

// In the bundle the worker source is embedded in a <script id="workerScript">;
// spin it from a Blob URL (works under file://). In dev, load worker.js.
function createWorker() {
    const inline = document.getElementById("workerScript");
    if (inline) {
        const url = URL.createObjectURL(
            new Blob([inline.textContent], { type: "text/javascript" })
        );
        return new Worker(url);
    }
    return new Worker("worker.js");
}

// Run the solver from `fromPositions`. `kind` is "solve" (animate the whole
// solution) or "hint" (apply just the next optimal move in play mode).
function runSolver(fromPositions, kind) {

    stopWorker();
    setSolving(true);
    startTime = Date.now();
    pendingKind = kind;

    if (kind === "solve") {
        clearSolution();
    }
    progress.textContent = "Solving... (0.0s)";

    worker = createWorker();

    worker.onmessage = (event) => {
        const data = event.data;

        if (data.type === "progress") {
            progress.textContent =
                "Solving... (" + elapsedSeconds() + "s)  frontier: " +
                formatNumber(data.frontier);
        }
        else if (data.type === "result") {
            progress.textContent = "Done in " + elapsedSeconds() + "s";
            setSolving(false);
            stopWorker();

            if (pendingKind === "hint") {
                applyHint(data.result);
            } else {
                renderResult(data.result, fromPositions);
            }
        }
        else if (data.type === "error") {
            progress.textContent = "";
            output.replaceChildren();
            const span = document.createElement("span");
            span.className = "error";
            span.textContent = data.message;
            output.appendChild(span);
            setSolving(false);
            stopWorker();
        }
    };

    worker.onerror = (event) => {
        progress.textContent = "";
        output.textContent = event.message || "Worker error";
        setSolving(false);
        stopWorker();
    };

    worker.postMessage({ type: "solve", input: buildText(fromPositions) });
}

// Highlight and apply the solver's next optimal move from the current play
// state, so a stuck player can nudge forward one step at a time.
function applyHint(result) {

    if (result === null) {
        progress.textContent = "No solution from here.";
        return;
    }
    if (result.moves.length === 0) {
        progress.textContent = "Already solved!";
        return;
    }

    const move = result.moves[0];
    const i = move.disk - 1;

    const word = move.direction > 0 ? "left (A)" : "right (D)";
    progress.textContent =
        "Hint: turn disk " + move.disk + " " + word +
        " (" + result.moves.length + " moves to go)";

    // A hint only points at the key to press — it highlights neither the disk
    // nor slides it, leaving the actual move for the player to make.
    flashMove(i, move.direction, false);
}

// --- Text definition (Advanced) -------------------------------------------

// Render the current model (or a given position array) as the solver's text
// format. Used both to feed the worker and to fill the Advanced textarea.
function buildText(positions) {

    const pos = positions || start;
    const lines = ["# Positions", ""];

    for (let i = 0; i < n; i++) {
        lines.push((i + 1) + ":" + pos[i]);
    }

    const couplingLines = [];
    for (let i = 0; i < n; i++) {
        const parts = [];
        for (let j = 0; j < n; j++) {
            if (j !== i && link[i][j] !== 0) {
                parts.push((j + 1) + (link[i][j] > 0 ? "+" : "-"));
            }
        }
        if (parts.length) {
            couplingLines.push((i + 1) + " -> " + parts.join(","));
        }
    }

    if (couplingLines.length) {
        lines.push("", "# Couplings", "", ...couplingLines);
    }

    return lines.join("\n");
}

function syncText() {
    inputArea.value = buildText(start);
    applyStatus.textContent = "";
}

// Parse the text format back into the model. Mirrors solver.js parseInput, but
// builds the n x n link matrix the board uses. Throws on malformed input.
function parseText(text) {

    const lines = text
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter((x) => x.length > 0 && !x.startsWith("#") && !x.startsWith("//"));

    const positions = new Map();
    const couplingLines = [];

    for (const line of lines) {
        if (line.includes("->")) {
            couplingLines.push(line);
        } else if (line.includes(":")) {
            const parts = line.split(":");
            if (parts.length !== 2) throw new Error("Invalid position line: " + line);
            positions.set(parseInt(parts[0].trim(), 10), parseInt(parts[1].trim(), 10));
        } else {
            throw new Error("Cannot parse line: " + line);
        }
    }

    if (positions.size === 0) throw new Error("No disk positions found.");

    const count = Math.max(...positions.keys());
    if (count > MAX_DISKS) throw new Error("Too many disks (max " + MAX_DISKS + ").");

    const newStart = [];
    for (let i = 1; i <= count; i++) {
        if (!positions.has(i)) throw new Error("Missing position for disk " + i);
        const p = positions.get(i);
        if (p < MIN_POS || p > MAX_POS) {
            throw new Error("Invalid position " + p + " on disk " + i);
        }
        newStart.push(p);
    }

    const newLink = blankLinks(count);
    const tokenRe = /^(\d+)\s*([+-])$/;

    for (const line of couplingLines) {
        const [left, right] = line.split("->");
        const src = parseInt(left.trim(), 10);
        if (src < 1 || src > count) throw new Error("Invalid source disk " + src);

        right.split(",").map((x) => x.trim()).filter(Boolean).forEach((token) => {
            const match = token.match(tokenRe);
            if (!match) throw new Error("Invalid coupling: " + token);
            const tgt = parseInt(match[1], 10);
            if (tgt < 1 || tgt > count) throw new Error("Invalid target disk " + tgt);
            if (tgt === src) return;   // self term is implicit
            newLink[src - 1][tgt - 1] = match[2] === "+" ? 1 : -1;
        });
    }

    return { count, start: newStart, link: newLink };
}

function applyText() {
    try {
        const parsed = parseText(inputArea.value);
        n = parsed.count;
        start = parsed.start;
        link = parsed.link;
        clampDisks();

        setMode("setup");
        refreshDiskUi();   // calls syncText(), which clears applyStatus

        applyStatus.textContent = "Applied to board.";
        applyStatus.style.color = "";
    } catch (err) {
        applyStatus.textContent = err.message;
        applyStatus.style.color = "#b00";
    }
}

// --- Events ----------------------------------------------------------------

setupTab.addEventListener("click", () => setMode("setup"));
playTab.addEventListener("click", () => setMode("play"));

// The Solve tab is the playback view; entering it (re)runs the optimal search
// against the current set-up so the steps always match the board.
solveTab.addEventListener("click", () => {
    setMode("playback");
    runSolver(start, "solve");
});

addDiskButton.addEventListener("click", addDisk);
removeDiskButton.addEventListener("click", () => removeDisk(n - 1));

linkDriver.addEventListener("change", () => {
    driver = parseInt(linkDriver.value, 10);
    selected = driver;        // keep the highlight on the turning disk
    renderBoard();
    renderLinkTargets();
});

hintButton.addEventListener("click", () => runSolver(live, "hint"));

resetPlayButton.addEventListener("click", () => {
    live = start.slice();
    moveCount = 0;
    clearSolution();
    progress.textContent = "";
    paint();
});

cancelButton.addEventListener("click", () => {
    stopWorker();
    setSolving(false);
    progress.textContent = "Cancelled after " + elapsedSeconds() + "s";
});

// Prev/Next behave exactly like clicking the adjacent step row: play that
// line's moves forward. Going back past the first step lands on the start.
prevStepButton.addEventListener("click", () => {
    if (currentStep <= 1) goToStep(0, false);
    else playStep(currentStep - 2);
});
nextStepButton.addEventListener("click", () => playStep(currentStep));
resetStepButton.addEventListener("click", () => goToStep(0, false));

applyTextButton.addEventListener("click", applyText);

// Keyboard: W/S pick a disk, A/D (or arrows) turn the selected one — matching
// the in-game controls. Ignored while typing in a field or during playback.
document.addEventListener("keydown", (e) => {

    const tag = (e.target.tagName || "").toLowerCase();
    if (tag === "textarea" || tag === "input" || tag === "select") return;
    if (mode === "playback") return;

    const key = e.key.toLowerCase();

    // Disk 1 sits at the bottom (column-reverse), so "up" raises the disk
    // index and "down" lowers it.
    if (key === "w" || key === "arrowup") {
        selectRod(selected + 1);
        e.preventDefault();
    } else if (key === "s" || key === "arrowdown") {
        selectRod(selected - 1);
        e.preventDefault();
    } else if (key === "a" || key === "arrowleft") {
        turn(selected, 1);   // forward (A): disk slides left
        e.preventDefault();
    } else if (key === "d" || key === "arrowright") {
        turn(selected, -1);  // backward (D): disk slides right
        e.preventDefault();
    }
});

// --- Init ------------------------------------------------------------------

diskCount.textContent = n + (n === 1 ? " disk" : " disks");
rebuildDriverOptions();
renderLinkTargets();
setMode("setup");
syncText();
