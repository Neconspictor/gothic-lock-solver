// Integration tests for the lock solver: exercise parseInput + solveLock
// end-to-end and verify the produced move sequence actually solves the lock.
// Uses Node's built-in test runner — run with `npm test` (no dependencies).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { parseInput, solveLock } = require("./solver.js");

const GOAL_POSITION = 4;

// Apply a single move ({ disk, direction }) to a state, returning a new state.
// `disk` is 1-based, mirroring the move format produced by solveLock.
function applyMove(state, move, actions) {

    const vec = actions[move.disk - 1];

    return state.map(
        (pos, i) => pos + move.direction * vec[i]
    );
}

// Replay a full move list from the start state, asserting every intermediate
// position stays within the legal 1..7 range, and return the final state.
function replay(startState, moves, actions) {

    let state = startState.slice();

    for (const move of moves) {

        state = applyMove(state, move, actions);

        for (const pos of state) {
            assert.ok(
                pos >= 1 && pos <= 7,
                `move ${JSON.stringify(move)} drove a disk out of range: ${state}`
            );
        }
    }

    return state;
}

test("parseInput reads the bundled lock.txt", () => {

    const text = fs.readFileSync(
        path.join(__dirname, "lock.txt"),
        "utf8"
    );

    const { startState, actions } = parseInput(text);

    assert.deepEqual(startState, [4, 4, 7, 7, 7]);

    // Self-couplings on the diagonal plus the declared cross-couplings.
    assert.deepEqual(actions, [
        [ 1, -1, -1,  0, -1],   // 1 -> 2-,3-,5-
        [-1,  1,  0,  0,  0],   // 2 -> 1-
        [ 0, -1,  1,  0,  0],   // 3 -> 2-
        [ 1,  1,  1,  1,  0],   // 4 -> 1+,2+,3+
        [ 0, -1,  1,  0,  1],   // 5 -> 2-,3+
    ]);
});

test("solveLock finds an optimal, valid solution for lock.txt", () => {

    const text = fs.readFileSync(
        path.join(__dirname, "lock.txt"),
        "utf8"
    );

    const { startState, actions } = parseInput(text);

    const result = solveLock(startState, actions);

    assert.ok(result, "solver returned no solution");

    // The known optimal length for this lock. The exact move sequence and the
    // expanded-state count may vary with heap tie-breaking, but the optimal
    // path length is invariant — so that is what we pin.
    assert.equal(result.moves.length, 30);

    // The real correctness check: replaying the moves must reach all-4s while
    // never leaving the legal range.
    const final = replay(startState, result.moves, actions);

    assert.deepEqual(
        final,
        Array(startState.length).fill(GOAL_POSITION)
    );
});

test("solveLock returns an empty plan when already at the goal", () => {

    const startState = [4, 4, 4];
    const actions = [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
    ];

    const result = solveLock(startState, actions);

    assert.deepEqual(result.moves, []);
    assert.equal(result.expanded, 0);
});

test("solveLock solves a minimal single-disk lock", () => {

    // One disk starting one step from the goal: exactly one move.
    const startState = [5];
    const actions = [[1]];

    const result = solveLock(startState, actions);

    assert.equal(result.moves.length, 1);
    assert.deepEqual(result.moves[0], { disk: 1, direction: -1 });

    const final = replay(startState, result.moves, actions);
    assert.deepEqual(final, [GOAL_POSITION]);
});

test("independent disks are decomposed instead of blowing up the search", () => {

    // The coupled cluster {1..5} from lock.txt plus five disks (6..10) with no
    // couplings at all. The uncoupled disks must not multiply the joint search
    // space: decomposition solves them as trivial single-disk subproblems.
    const text = `
        1:4
        2:4
        3:7
        4:7
        5:7
        6:2
        7:1
        8:6
        9:3
        10:1

        1 -> 2-,3-,5-
        2 -> 1-
        3 -> 2-
        4 -> 1+,2+,3+
        5 -> 2-,3+
    `;

    const { startState, actions } = parseInput(text);

    const result = solveLock(startState, actions);

    assert.ok(result, "solver returned no solution");

    // Replaying must reach all-4s while staying in range — the real check that
    // the per-component moves were mapped back to the right disks.
    const final = replay(startState, result.moves, actions);
    assert.deepEqual(final, Array(startState.length).fill(GOAL_POSITION));

    // The cluster {1..5} is the same subproblem as lock.txt (30 moves). The
    // five lone disks add |pos-4| self-moves each: |2-4|+|1-4|+|6-4|+|3-4|+|1-4|
    // = 2+3+2+1+3 = 11. Optimal total = 41.
    assert.equal(result.moves.length, 41);
});

test("integer-encoded keys do not collide across distinct states", () => {

    // Regression guard for the base-7 encoding: two different reachable states
    // must not be conflated. Disks far apart in position would alias if the
    // encoding were buggy (e.g. wrong digit base). Solving must still succeed.
    const startState = [1, 7, 1, 7];
    const actions = [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
    ];

    const result = solveLock(startState, actions);

    assert.ok(result);

    const final = replay(startState, result.moves, actions);
    assert.deepEqual(final, Array(4).fill(GOAL_POSITION));

    // |1-4| + |7-4| + |1-4| + |7-4| = 3+3+3+3, each disk independent → 12 moves.
    assert.equal(result.moves.length, 12);
});
