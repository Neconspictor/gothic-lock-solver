// UI controller: wires the DOM to a Web Worker that runs the solver off the
// main thread, so the page stays responsive and can show live progress.

const solveButton =
    document.getElementById("solveButton");

const cancelButton =
    document.getElementById("cancelButton");

const inputArea =
    document.getElementById("input");

const output =
    document.getElementById("output");

const progress =
    document.getElementById("progress");

const progressBar =
    document.getElementById("progressBar");

const stepNav =
    document.getElementById("stepNav");

const prevStepButton =
    document.getElementById("prevStepButton");

const nextStepButton =
    document.getElementById("nextStepButton");

const resetStepButton =
    document.getElementById("resetStepButton");

const stepStatus =
    document.getElementById("stepStatus");

let worker = null;
let startTime = 0;

// Step-by-step playback state. `stepElements` holds one <div> per solution
// line; `currentStep` is the 1-based index of the highlighted line (0 means
// no solution loaded / nav hidden). `stepRanges` maps each line to the
// original move numbers it covers (a collapsed run spans several moves), and
// `totalMoves` is the total number of moves in the solution.
let stepElements = [];
let stepRanges = [];
let currentStep = 0;
let totalMoves = 0;

function formatNumber(n) {
    return n.toLocaleString();
}

function elapsedSeconds() {
    return ((Date.now() - startTime) / 1000).toFixed(1);
}

function setSolving(isSolving) {

    solveButton.disabled = isSolving;
    cancelButton.disabled = !isSolving;
    inputArea.disabled = isSolving;

    progressBar.classList.toggle("active", isSolving);
}

function stopWorker() {

    if (worker) {
        worker.terminate();
        worker = null;
    }
}

// Creates the solver Worker. In the bundled single-file build the worker
// source is embedded in a <script id="workerScript"> element, so we spin the
// Worker from a Blob URL (this also works when opened via file://). In dev,
// no such element exists and we load the standalone worker.js over HTTP.
function createWorker() {

    const inline =
        document.getElementById("workerScript");

    if (inline) {

        const url =
            URL.createObjectURL(
                new Blob(
                    [inline.textContent],
                    { type: "text/javascript" }
                )
            );

        return new Worker(url);
    }

    return new Worker("worker.js");
}

function renderResult(result) {

    resetSteps();

    if (result === null) {

        output.textContent =
            "Lock is not solvable.";
        return;
    }

    // Collapse a run of consecutive moves on the same disk in the same
    // direction into a single line with a count, so the user reads
    // "Disk 5: right (D) (3x)" instead of three identical lines.
    const steps = [];

    result.moves.forEach((move) => {

        const last = steps[steps.length - 1];

        if (
            last &&
            last.disk === move.disk &&
            last.direction === move.direction
        ) {
            last.count += 1;
        } else {
            steps.push({
                disk: move.disk,
                direction: move.direction,
                count: 1
            });
        }
    });

    // Number each line by the original move positions it covers, so a
    // collapsed run reads as a range ("2. - 4.") rather than a single index.
    let moveNumber = 1;

    steps.forEach((step) => {

        const start = moveNumber;
        const end = moveNumber + step.count - 1;

        step.start = start;
        step.end = end;

        step.label =
            (step.count > 1 ? start + ". - " + end + "." : start + ".");

        moveNumber = end + 1;
    });

    // Pad the move-number labels, disk numbers, and direction words to
    // common widths so the "Disk", direction, and "(A)/(D)" columns all line
    // up across every row (requires the output font to be monospace).
    const labelWidth = steps.reduce(
        (max, step) => Math.max(max, step.label.length),
        0
    );

    const diskWidth = steps.reduce(
        (max, step) => Math.max(max, String(step.disk).length),
        0
    );

    const wordWidth = Math.max("left".length, "right".length);

    // Build the output as discrete elements: a header line plus one <div> per
    // step, so individual steps can be highlighted during playback.
    output.replaceChildren();

    const header = document.createElement("div");
    header.className = "result-header";
    header.textContent =
        "Optimal solution (" + result.moves.length + " moves)";
    output.appendChild(header);

    totalMoves = result.moves.length;
    stepRanges = steps.map((step) => ({ start: step.start, end: step.end }));

    stepElements = steps.map((step) => {

        const word = step.direction > 0 ? "left" : "right";
        const letter = step.direction > 0 ? "(A)" : "(D)";

        const line = document.createElement("div");
        line.className = "step";
        line.textContent =
            step.label.padEnd(labelWidth) +
            " Disk " +
            String(step.disk).padStart(diskWidth) +
            ": " +
            word.padEnd(wordWidth) +
            " " +
            letter +
            (step.count > 1 ? " (" + step.count + "x)" : "");

        output.appendChild(line);
        return line;
    });

    // Begin playback on step 1, as requested.
    if (stepElements.length > 0) {
        stepNav.hidden = false;
        goToStep(1);
    }
}

// --- Step-by-step playback -------------------------------------------------

function resetSteps() {

    stepElements = [];
    stepRanges = [];
    currentStep = 0;
    totalMoves = 0;
    stepNav.hidden = true;
}

function updateStepUi() {

    stepElements.forEach((el, index) => {
        el.classList.toggle("current", index + 1 === currentStep);
    });

    prevStepButton.disabled = currentStep <= 1;
    nextStepButton.disabled = currentStep >= stepElements.length;

    // Show the move range this line covers. A collapsed run of in-sync moves
    // reads as "Move 20-23 of 26"; a single move just reads "Move 20 of 26".
    const range = stepRanges[currentStep - 1];

    const label =
        range && range.end > range.start
            ? range.start + "-" + range.end
            : String(range ? range.start : currentStep);

    stepStatus.textContent =
        "Move " + label + " of " + totalMoves;
}

function goToStep(step) {

    currentStep =
        Math.max(1, Math.min(stepElements.length, step));

    updateStepUi();

    const active = stepElements[currentStep - 1];

    if (active) {
        active.scrollIntoView({ block: "nearest" });
    }
}

function startSolve() {

    // A fresh worker per run keeps state clean and makes Cancel a simple
    // terminate() — the search thread is killed instantly, no cooperative
    // cancellation flag to thread through the solver.
    stopWorker();

    setSolving(true);
    startTime = Date.now();

    resetSteps();
    output.textContent = "";
    progress.textContent = "Solving... (0.0s)";

    worker = createWorker();

    worker.onmessage = function (event) {

        const data = event.data;

        if (data.type === "progress") {

            progress.textContent =
                "Solving... (" +
                elapsedSeconds() +
                "s)  expanded: " +
                formatNumber(data.expanded) +
                "  frontier: " +
                formatNumber(data.frontier);
        }
        else if (data.type === "result") {

            progress.textContent =
                "Done in " + elapsedSeconds() + "s";

            renderResult(data.result);

            setSolving(false);
            stopWorker();
        }
        else if (data.type === "error") {

            progress.textContent = "";

            output.innerHTML =
                '<span class="error">' +
                data.message +
                "</span>";

            setSolving(false);
            stopWorker();
        }
    };

    worker.onerror = function (event) {

        progress.textContent = "";

        output.innerHTML =
            '<span class="error">' +
            (event.message || "Worker error") +
            "</span>";

        setSolving(false);
        stopWorker();
    };

    worker.postMessage({
        type: "solve",
        input: inputArea.value
    });
}

solveButton.addEventListener("click", startSolve);

prevStepButton.addEventListener("click", () => goToStep(currentStep - 1));
nextStepButton.addEventListener("click", () => goToStep(currentStep + 1));
resetStepButton.addEventListener("click", () => goToStep(1));

cancelButton.addEventListener("click", () => {

    stopWorker();
    setSolving(false);

    progress.textContent =
        "Cancelled after " + elapsedSeconds() + "s";
});
