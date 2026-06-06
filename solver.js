// Pure lock-solver logic: input parsing, a binary-heap priority queue, and the
// A* search. No DOM and no Worker APIs are referenced here, so this file can be
// loaded into a Worker (via importScripts), the main thread, or a test runner.

function parseInput(text) {

    const lines = text
        .split(/\r?\n/)
        .map(x => x.trim())
        .filter(x =>
            x.length > 0 &&
            !x.startsWith("#") &&
            !x.startsWith("//")
        );

    const positions = new Map();
    const couplings = [];

    for (const line of lines) {

        if (line.includes("->")) {
            couplings.push(line);
        }
        else if (line.includes(":")) {

            const parts = line.split(":");

            if (parts.length !== 2) {
                throw new Error("Invalid position line: " + line);
            }

            const disk = parseInt(parts[0].trim());
            const pos = parseInt(parts[1].trim());

            positions.set(disk, pos);
        }
        else {
            throw new Error("Cannot parse line: " + line);
        }
    }

    if (positions.size === 0) {
        throw new Error("No disk positions found.");
    }

    const diskCount = Math.max(...positions.keys());

    const startState = [];

    for (let i = 1; i <= diskCount; i++) {

        if (!positions.has(i)) {
            throw new Error("Missing position for disk " + i);
        }

        const pos = positions.get(i);

        if (pos < 1 || pos > 7) {
            throw new Error(
                "Invalid position " +
                pos +
                " on disk " +
                i
            );
        }

        startState.push(pos);
    }

    const actions = [];

    for (let i = 0; i < diskCount; i++) {

        const vec = Array(diskCount).fill(0);

        // self coupling
        vec[i] = 1;

        actions.push(vec);
    }

    const regex = /^(\d+)\s*([+-])$/;

    for (const line of couplings) {

        const [left, right] = line.split("->");

        const sourceDisk =
            parseInt(left.trim());

        if (
            sourceDisk < 1 ||
            sourceDisk > diskCount
        ) {
            throw new Error(
                "Invalid source disk " +
                sourceDisk
            );
        }

        const tokens = right
            .split(",")
            .map(x => x.trim())
            .filter(x => x.length > 0);

        for (const token of tokens) {

            const match = token.match(regex);

            if (!match) {
                throw new Error(
                    "Invalid coupling: " +
                    token
                );
            }

            const targetDisk =
                parseInt(match[1]);

            const sign =
                match[2];

            if (
                targetDisk < 1 ||
                targetDisk > diskCount
            ) {
                throw new Error(
                    "Invalid target disk " +
                    targetDisk
                );
            }

            actions[sourceDisk - 1][targetDisk - 1] =
                sign === "+"
                ? 1
                : -1;
        }
    }

    return {
        startState,
        actions
    };
}

class PriorityQueue {

    constructor() {
        this.heap = [];
    }

    push(item) {

        this.heap.push(item);

        let i =
            this.heap.length - 1;

        while (i > 0) {

            const p =
                Math.floor((i - 1) / 2);

            if (
                this.heap[p].f <=
                this.heap[i].f
            ) {
                break;
            }

            [
                this.heap[p],
                this.heap[i]
            ] =
            [
                this.heap[i],
                this.heap[p]
            ];

            i = p;
        }
    }

    pop() {

        if (
            this.heap.length === 0
        ) {
            return null;
        }

        const result =
            this.heap[0];

        const end =
            this.heap.pop();

        if (
            this.heap.length > 0
        ) {

            this.heap[0] = end;

            let i = 0;

            while (true) {

                let smallest = i;

                const left =
                    2 * i + 1;

                const right =
                    2 * i + 2;

                if (
                    left <
                    this.heap.length &&
                    this.heap[left].f <
                    this.heap[smallest].f
                ) {
                    smallest = left;
                }

                if (
                    right <
                    this.heap.length &&
                    this.heap[right].f <
                    this.heap[smallest].f
                ) {
                    smallest = right;
                }

                if (
                    smallest === i
                ) {
                    break;
                }

                [
                    this.heap[i],
                    this.heap[smallest]
                ] =
                [
                    this.heap[smallest],
                    this.heap[i]
                ];

                i = smallest;
            }
        }

        return result;
    }

    size() {
        return this.heap.length;
    }
}

function solveLock(
    startState,
    actions,
    onProgress
) {

    const diskCount =
        startState.length;

    // Encode a state (positions 1..7) as a single base-7 integer. Each disk
    // contributes one base-7 digit (pos - 1, range 0..6). This is exact for up
    // to ~18 disks (7^18 < 2^53), far beyond any real lock, and replaces the
    // old "4,4,7,..." string keys to cut allocations and HashMap costs.
    function encode(state) {

        let key = 0;

        for (let i = diskCount - 1; i >= 0; i--) {
            key = key * 7 + (state[i] - 1);
        }

        return key;
    }

    const goal =
        Array(diskCount).fill(4);

    const goalKey =
        encode(goal);

    const startKey =
        encode(startState);

    if (
        startKey === goalKey
    ) {
        return {
            moves: [],
            expanded: 0
        };
    }

    let maxMoveStrength = 1;

    for (const vec of actions) {

        let strength = 0;

        for (const v of vec) {
            strength += Math.abs(v);
        }

        maxMoveStrength =
            Math.max(
                maxMoveStrength,
                strength
            );
    }

    function heuristic(state) {

        let d = 0;

        for (const x of state) {
            d += Math.abs(x - 4);
        }

        return Math.ceil(
            d / maxMoveStrength
        );
    }

    const open =
        new PriorityQueue();

    const gScore =
        new Map();

    const parent =
        new Map();

    const moveTaken =
        new Map();

    gScore.set(startKey, 0);

    open.push({
        f: heuristic(startState),
        g: 0,
        state: startState
    });

    let expanded = 0;

    // Report progress every PROGRESS_INTERVAL expansions so the UI thread
    // gets a steady stream of updates without being flooded with messages.
    const PROGRESS_INTERVAL = 20000;

    while (
        open.size() > 0
    ) {

        const current =
            open.pop();

        const state =
            current.state;

        const stateKey =
            encode(state);

        if (
            current.g >
            (gScore.get(stateKey)
            ?? Infinity)
        ) {
            continue;
        }

        expanded++;

        if (
            onProgress &&
            expanded % PROGRESS_INTERVAL === 0
        ) {
            onProgress(expanded, open.size());
        }

        if (
            stateKey === goalKey
        ) {

            const path = [];

            let key = stateKey;

            while (
                key !== startKey
            ) {

                path.push(
                    moveTaken.get(key)
                );

                key =
                    parent.get(key);
            }

            path.reverse();

            return {
                moves: path,
                expanded
            };
        }

        for (
            let disk = 0;
            disk < diskCount;
            disk++
        ) {

            for (
                const direction of [1, -1]
            ) {

                const vec =
                    actions[disk];

                const next =
                    [...state];

                let legal = true;

                for (
                    let i = 0;
                    i < diskCount;
                    i++
                ) {

                    next[i] +=
                        direction *
                        vec[i];

                    if (
                        next[i] < 1 ||
                        next[i] > 7
                    ) {
                        legal = false;
                        break;
                    }
                }

                if (!legal) {
                    continue;
                }

                const nextKey =
                    encode(next);

                const tentativeG =
                    current.g + 1;

                if (
                    tentativeG <
                    (gScore.get(nextKey)
                    ?? Infinity)
                ) {

                    gScore.set(
                        nextKey,
                        tentativeG
                    );

                    parent.set(
                        nextKey,
                        stateKey
                    );

                    moveTaken.set(
                        nextKey,
                        {
                            disk:
                                disk + 1,
                            direction
                        }
                    );

                    open.push({
                        f:
                            tentativeG +
                            heuristic(next),
                        g:
                            tentativeG,
                        state:
                            next
                    });
                }
            }
        }
    }

    return null;
}

// Export for environments that have a module system (e.g. a test runner),
// while staying a no-op in the browser / Worker global scope.
if (typeof module !== "undefined" && module.exports) {
    module.exports = { parseInput, PriorityQueue, solveLock };
}
