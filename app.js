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

let worker = null;
let startTime = 0;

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

    if (result === null) {

        output.textContent =
            "Lock is not solvable.";
        return;
    }

    let text = "";

    text +=
        "Optimal solution (" +
        result.moves.length +
        " moves)\n\n";

    result.moves.forEach((move, index) => {

        text +=
            (index + 1) +
            ". Disk " +
            move.disk +
            (move.direction > 0 ? "+" : "-") +
            "\n";
    });

    text +=
        "\nExpanded states: " +
        formatNumber(result.expanded);

    output.textContent = text;
}

function startSolve() {

    // A fresh worker per run keeps state clean and makes Cancel a simple
    // terminate() — the search thread is killed instantly, no cooperative
    // cancellation flag to thread through the solver.
    stopWorker();

    setSolving(true);
    startTime = Date.now();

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

cancelButton.addEventListener("click", () => {

    stopWorker();
    setSolving(false);

    progress.textContent =
        "Cancelled after " + elapsedSeconds() + "s";
});
