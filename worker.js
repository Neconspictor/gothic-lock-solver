// Worker entry point. Loads the pure solver logic, then parses + solves in this
// background thread, streaming progress back to the UI so the page never blocks.

importScripts("solver.js");

self.onmessage = function (event) {

    if (event.data.type !== "solve") {
        return;
    }

    try {

        const parsed =
            parseInput(event.data.input);

        const result =
            solveLock(
                parsed.startState,
                parsed.actions,
                (expanded, frontier) => {
                    self.postMessage({
                        type: "progress",
                        expanded,
                        frontier
                    });
                }
            );

        self.postMessage({
            type: "result",
            result
        });
    }
    catch (err) {

        self.postMessage({
            type: "error",
            message: err.message
        });
    }
};
