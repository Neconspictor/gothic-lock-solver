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

// A binary min-heap specialised for the A* search below. Instead of boxing each
// frontier entry in a { f, g, state } object, it keeps three parallel numeric
// arrays, so a push is a handful of number writes with no allocation and the
// whole frontier lives in flat, cache-friendly typed-array memory:
//
//   _f   : Int32Array    priority (g + heuristic); the heap is ordered by this
//   _g   : Int32Array    cost-so-far, carried so pop can do its stale check
//                        without having to decode the state
//   _key : Float64Array  base-7 encoded state (can exceed 32 bits, so a float)
//
// pop() returns the state key and leaves the matching g in `poppedG`, so a pop
// also allocates nothing. The arrays grow by doubling when full.
class PriorityQueue {

    constructor(capacity = 1024) {
        this._f = new Int32Array(capacity);
        this._g = new Int32Array(capacity);
        this._key = new Float64Array(capacity);
        this._size = 0;
        this.poppedG = 0;
    }

    size() {
        return this._size;
    }

    // The smallest priority currently in the heap, or Infinity when empty. The
    // bidirectional search reads this as the minimum-f lower bound of a frontier
    // for its termination test. A stale entry (one a cheaper path superseded)
    // can sit at the root, but its f only ever over- or under-states the live
    // minimum in the safe direction, so this stays a valid lower bound.
    peekF() {
        return this._size > 0 ? this._f[0] : Infinity;
    }

    _grow() {

        const capacity = this._f.length * 2;

        const f = new Int32Array(capacity);
        const g = new Int32Array(capacity);
        const key = new Float64Array(capacity);

        f.set(this._f);
        g.set(this._g);
        key.set(this._key);

        this._f = f;
        this._g = g;
        this._key = key;
    }

    push(f, g, key) {

        if (this._size === this._f.length) {
            this._grow();
        }

        const fs = this._f;
        const gs = this._g;
        const keys = this._key;

        // Sift up with the "hole" technique: slide parents down into the hole
        // instead of swapping pairs, halving the writes per level climbed.
        let i = this._size++;

        while (i > 0) {

            const parent = (i - 1) >> 1;

            if (fs[parent] <= f) {
                break;
            }

            fs[i] = fs[parent];
            gs[i] = gs[parent];
            keys[i] = keys[parent];

            i = parent;
        }

        fs[i] = f;
        gs[i] = g;
        keys[i] = key;
    }

    // Precondition: the queue is non-empty (callers guard with size() > 0).
    pop() {

        const fs = this._f;
        const gs = this._g;
        const keys = this._key;

        const rootKey = keys[0];
        this.poppedG = gs[0];

        const n = --this._size;

        if (n > 0) {

            // Sift the old last element down from the root, again moving the
            // smaller child up into the hole rather than swapping.
            const f = fs[n];
            const g = gs[n];
            const key = keys[n];

            const half = n >> 1;   // indices >= half are leaves

            let i = 0;

            while (i < half) {

                let child = 2 * i + 1;
                const right = child + 1;

                if (right < n && fs[right] < fs[child]) {
                    child = right;
                }

                if (fs[child] >= f) {
                    break;
                }

                fs[i] = fs[child];
                gs[i] = gs[child];
                keys[i] = keys[child];

                i = child;
            }

            fs[i] = f;
            gs[i] = g;
            keys[i] = key;
        }

        return rootKey;
    }
}

// Split the lock into independent subproblems, solve each, and stitch the
// move lists back together.
//
// A move on disk d only ever changes the disks d touches — its self-coupling
// plus its declared couplings; it can never shift a disk outside that set. So
// if we partition the disks into connected components (two disks joined
// whenever some single move touches both), no move ever spans two components,
// and each component's disks can only be driven by that component's own moves.
// The components are therefore fully independent: solve each to all-4s on its
// own and concatenate the results. This stays optimal, because no move can
// make progress in two components at once, so the optimal cost of the whole
// lock is exactly the sum of the per-component optimal costs.
//
// This is what lets an uncoupled disk (or any lightly-coupled cluster) drop
// out of the big joint search rather than multiplying its 7^n state space by
// another factor of 7 for every independent disk.
function solveLock(
    startState,
    actions,
    onProgress
) {

    const diskCount = startState.length;

    // Union-find over disks: union all disks each single move touches.
    const parent = new Int32Array(diskCount);
    for (let i = 0; i < diskCount; i++) {
        parent[i] = i;
    }

    function find(x) {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];   // path halving
            x = parent[x];
        }
        return x;
    }

    for (let d = 0; d < diskCount; d++) {

        const vec = actions[d];
        let first = -1;

        for (let i = 0; i < diskCount; i++) {

            if (vec[i] === 0) {
                continue;
            }

            if (first === -1) {
                first = i;
            }
            else {
                const ra = find(first);
                const rb = find(i);
                if (ra !== rb) {
                    parent[ra] = rb;
                }
            }
        }
    }

    // Bucket disks by component root, each bucket in ascending disk order.
    const components = new Map();

    for (let i = 0; i < diskCount; i++) {

        const root = find(i);

        let bucket = components.get(root);
        if (!bucket) {
            bucket = [];
            components.set(root, bucket);
        }
        bucket.push(i);
    }

    // One component → nothing to decompose; run the core search directly so
    // the common case keeps its exact behaviour and progress reporting.
    if (components.size === 1) {
        return searchComponent(startState, actions, onProgress);
    }

    const moves = [];
    let expanded = 0;

    for (const disks of components.values()) {

        const k = disks.length;

        // Project the start state and the component's own moves onto its disks,
        // re-indexed 0..k-1. A move is "owned" by the component containing its
        // disk, and all the disks it touches are in that same component, so the
        // projection captures every non-zero entry of that move.
        const subStart = new Array(k);
        for (let j = 0; j < k; j++) {
            subStart[j] = startState[disks[j]];
        }

        const subActions = [];
        for (let j = 0; j < k; j++) {

            const vec = actions[disks[j]];
            const subVec = new Array(k);

            for (let t = 0; t < k; t++) {
                subVec[t] = vec[disks[t]];
            }

            subActions.push(subVec);
        }

        // Offset progress by what earlier components already expanded so the
        // UI sees a single monotonic count across the whole run.
        const base = expanded;

        const sub = searchComponent(
            subStart,
            subActions,
            onProgress
                ? (exp, frontier) => onProgress(base + exp, frontier)
                : undefined
        );

        // A component with no solution means the whole lock is unsolvable.
        if (sub === null) {
            return null;
        }

        // Map sub-disk indices back to the original 1-based disk numbers.
        for (const m of sub.moves) {
            moves.push({
                disk: disks[m.disk - 1] + 1,
                direction: m.direction
            });
        }

        expanded += sub.expanded;
    }

    return { moves, expanded };
}

// Core single-subproblem search: bidirectional A* over the full joint state
// space of the disks it is handed. solveLock (above) splits a lock into
// independent components and calls this once per component, so by the time we
// get here every disk is genuinely coupled to the rest of the group.
function searchComponent(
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

    // maxChange[i] is the largest absolute shift any single move can apply to
    // disk i (the max |actions[d][i]| over all moves d). The self-coupling on
    // every disk guarantees this is >= 1, so it is always a safe divisor. It is
    // the per-disk analogue of maxMoveStrength: where that bounds how fast the
    // *total* distance can shrink, this bounds how fast *one* disk can move.
    const maxChange = new Int32Array(diskCount);

    for (const vec of actions) {
        for (let i = 0; i < diskCount; i++) {
            const a = Math.abs(vec[i]);
            if (a > maxChange[i]) {
                maxChange[i] = a;
            }
        }
    }

    // --- Pattern databases -------------------------------------------------
    //
    // For 8+ disks the sum/per-disk bounds below are too loose: a heavily
    // coupled lock has a deep optimal solution, so A* (even bidirectional)
    // explores enough of the 7^n state space to exhaust memory.
    //
    // A pattern database fixes this. Pick a subset ("group") of disks and solve
    // the lock considering only those disks — project every state onto the
    // group and ignore what the other disks do, including whether a move would
    // push an out-of-group disk out of range. A breadth-first sweep of that
    // small abstract space (7^|group| states) records, for every projected
    // configuration, the exact minimum number of moves to drive the group to
    // its target. Because the abstraction only ever *removes* constraints, that
    // count is a lower bound on the real distance, so it is an admissible,
    // consistent heuristic (each real edge maps to an abstract edge of cost
    // <= 1) — and a far tighter one, since it captures the full coupling
    // *within* the group.
    //
    // We tile the disks with overlapping windows of up to GROUP_MAX disks so
    // every disk lands in some group, then take the max of the per-group
    // lookups: max of admissible/consistent heuristics is admissible and
    // consistent. We cannot *add* the lookups because one move can advance
    // several groups at once, which an additive database would double-count.
    // The sum/per-disk bounds stay in the max too — they can still win when
    // many disks must move independently across group boundaries.
    //
    // Forward search aims at the goal and backward search at the start, so each
    // group gets two databases, one swept from each target.
    const GROUP_MAX = 6;

    const groups = [];

    {
        let windowStart = 0;

        while (true) {

            const end = Math.min(windowStart + GROUP_MAX, diskCount);
            const begin = Math.max(0, end - GROUP_MAX);
            const k = end - begin;

            // Local base-7 place values for the k disks in this window.
            const pow = new Float64Array(k);
            pow[0] = 1;
            for (let j = 1; j < k; j++) {
                pow[j] = pow[j - 1] * 7;
            }

            // The projected move set: each disk-move restricted to this window,
            // dropping moves that touch none of its disks (those are no-ops in
            // the projection and could never change the abstract state).
            const projMoves = [];

            for (let d = 0; d < diskCount; d++) {

                const delta = new Int8Array(k);
                let touches = false;

                for (let j = 0; j < k; j++) {
                    const v = actions[d][begin + j];
                    delta[j] = v;
                    if (v !== 0) {
                        touches = true;
                    }
                }

                if (touches) {
                    projMoves.push(delta);
                }
            }

            groups.push({ begin, end, k, pow, projMoves, size: pow[k - 1] * 7 });

            if (end === diskCount) {
                break;
            }

            windowStart += GROUP_MAX;
        }
    }

    // Breadth-first sweep of one group's abstract space outward from `sourcePos`
    // (the group-local positions of the target). Returns an Int16Array indexed
    // by the group's base-7 key holding the distance to the target, or -1 for
    // states the sweep never reached. A real-reachable state always gets a
    // finite value (the abstraction has at least every real edge); the -1
    // fallback reads as "no bound" at lookup time, which stays admissible.
    function buildPattern(group, sourcePos) {

        const { k, pow, projMoves, size } = group;

        const dist = new Int16Array(size).fill(-1);
        const queue = new Int32Array(size);
        const pos = new Int32Array(k);

        let sourceKey = 0;
        for (let j = 0; j < k; j++) {
            sourceKey += (sourcePos[j] - 1) * pow[j];
        }

        dist[sourceKey] = 0;
        queue[0] = sourceKey;

        let head = 0;
        let tail = 1;

        while (head < tail) {

            const cur = queue[head++];
            const nextDist = dist[cur] + 1;

            // Decode the current abstract state into group-local positions.
            let key = cur;
            for (let j = 0; j < k; j++) {
                pos[j] = (key % 7) + 1;
                key = Math.floor(key / 7);
            }

            for (let m = 0; m < projMoves.length; m++) {

                const delta = projMoves[m];

                for (let dir = -1; dir <= 1; dir += 2) {

                    let nextKey = 0;
                    let legal = true;

                    for (let j = 0; j < k; j++) {
                        const p = pos[j] + dir * delta[j];
                        if (p < 1 || p > 7) {
                            legal = false;
                            break;
                        }
                        nextKey += (p - 1) * pow[j];
                    }

                    if (legal && dist[nextKey] === -1) {
                        dist[nextKey] = nextDist;
                        queue[tail++] = nextKey;
                    }
                }
            }
        }

        return dist;
    }

    // Per-direction databases. Forward target = goal (all 4s); backward target
    // = the start state. Group-local source positions are read off each.
    const fwdPDB = [];
    const bwdPDB = [];

    for (const group of groups) {

        const goalPos = new Int32Array(group.k).fill(4);
        const startPos = new Int32Array(group.k);
        for (let j = 0; j < group.k; j++) {
            startPos[j] = startState[group.begin + j];
        }

        fwdPDB.push(buildPattern(group, goalPos));
        bwdPDB.push(buildPattern(group, startPos));
    }

    // For the hot expansion loop: which groups each disk feeds, and with what
    // base-7 place value, so a successor's per-group keys fold together in the
    // same pass that builds its full key.
    const diskGroups = [];     // diskGroups[i]    = Int32Array of group indices
    const diskGroupPows = [];  // diskGroupPows[i] = Float64Array of place values

    for (let i = 0; i < diskCount; i++) {

        const gs = [];
        const ps = [];

        for (let g = 0; g < groups.length; g++) {
            const group = groups[g];
            if (i >= group.begin && i < group.end) {
                gs.push(g);
                ps.push(group.pow[i - group.begin]);
            }
        }

        diskGroups.push(Int32Array.from(gs));
        diskGroupPows.push(Float64Array.from(ps));
    }

    // Full admissible heuristic toward `target`, combining the two scalar bounds
    // with every pattern-database lookup and taking their max:
    //
    //   sum-bound : ceil( total distance / maxMoveStrength ) — every edge cuts
    //               the total distance by at most maxMoveStrength, so this many
    //               moves are unavoidable. Tight when disks move independently.
    //   disk-bound: max over disks of ceil( |distance_i| / maxChange[i] ) — disk
    //               i alone needs this many moves since no move shifts it by
    //               more than maxChange[i], and all disks share one move stream.
    //   pdb-bound : exact min moves to solve each group in isolation (above).
    //
    // `pdbs` selects the matching per-direction database set. Used for the two
    // seed nodes; the hot loop below inlines the same computation as it folds
    // each successor's keys.
    function fullH(state, target, pdbs) {

        let sum = 0;
        let perDisk = 0;

        for (let i = 0; i < diskCount; i++) {
            const a = Math.abs(state[i] - target[i]);
            sum += a;
            const c = Math.ceil(a / maxChange[i]);
            if (c > perDisk) {
                perDisk = c;
            }
        }

        const sumBound = Math.ceil(sum / maxMoveStrength);
        let h = sumBound > perDisk ? sumBound : perDisk;

        for (let g = 0; g < groups.length; g++) {

            const group = groups[g];

            let key = 0;
            for (let j = 0; j < group.k; j++) {
                key += (state[group.begin + j] - 1) * group.pow[j];
            }

            const d = pdbs[g][key];
            if (d > h) {
                h = d;
            }
        }

        return h;
    }

    // pow7[i] is 7^i. The neighbour loop folds each successor's base-7 key
    // together as it walks the disks, so we never build an intermediate state
    // array per edge — the key (and heuristic) fall out of the same pass.
    const pow7 = new Float64Array(diskCount);
    pow7[0] = 1;
    for (let i = 1; i < diskCount; i++) {
        pow7[i] = pow7[i - 1] * 7;
    }

    // Decode a base-7 key back into a 1..7 position array (writes into `out`).
    function decode(key, out) {
        for (let i = 0; i < diskCount; i++) {
            out[i] = (key % 7) + 1;
            key = Math.floor(key / 7);
        }
    }

    // Moves are stored as a single integer rather than a { disk, direction }
    // object: bit 0 is the direction (1 = +, 0 = -), the rest is the 0-based
    // disk. Only the handful of moves on the final path get decoded back.
    function encodeMove(disk, direction) {
        return (disk << 1) | (direction === 1 ? 1 : 0);
    }

    // Bidirectional A*: search outward from the start toward the goal and,
    // simultaneously, backward from the goal toward the start, expanding
    // whichever frontier is currently smaller. Because the move set is closed
    // under negation (every disk offers both its + and - vector), the state
    // graph is undirected, so the backward search reuses the exact same
    // neighbour expansion — only its heuristic target differs. Meeting in the
    // middle turns an O(b^d) search into roughly O(b^(d/2)).
    //
    // Everything is kept in length-2 arrays indexed by direction:
    //   index 0 = forward  (target = goal),  index 1 = backward (target = start)
    const FWD = 0;
    const BWD = 1;

    const target = [goal, startState];

    const open = [new PriorityQueue(), new PriorityQueue()];
    const gScore = [new Map(), new Map()];
    const parent = [new Map(), new Map()];
    const moveTaken = [new Map(), new Map()];

    gScore[FWD].set(startKey, 0);
    open[FWD].push(fullH(startState, goal, fwdPDB), 0, startKey);

    gScore[BWD].set(goalKey, 0);
    open[BWD].push(fullH(goal, startState, bwdPDB), 0, goalKey);

    // Best meeting found so far: M is its total path length, meetKey the node
    // where the two searches join. M doubles as the optimal-cost upper bound
    // that drives termination.
    let M = Infinity;
    let meetKey = -1;

    // Reused scratch buffer for the current state; decoded once per expansion.
    const state = new Array(diskCount);

    // Reused per-edge accumulator for each group's base-7 key.
    const numGroups = groups.length;
    const gk = new Float64Array(numGroups);

    let expanded = 0;

    // Report progress every PROGRESS_INTERVAL expansions so the UI thread
    // gets a steady stream of updates without being flooded with messages.
    const PROGRESS_INTERVAL = 20000;

    while (open[FWD].size() > 0 && open[BWD].size() > 0) {

        // Termination: each frontier's minimum f is a lower bound on the length
        // of any solution still routed through that side. Once either bound
        // reaches the best meeting cost M, no shorter path can remain, so the
        // M found so far is optimal. (While M is Infinity this never fires.)
        if (open[FWD].peekF() >= M || open[BWD].peekF() >= M) {
            break;
        }

        // Expand the smaller frontier; balancing the two is what realises the
        // b^(d/2) win rather than letting one side blow up to b^d.
        const dir =
            open[FWD].size() <= open[BWD].size()
            ? FWD
            : BWD;

        const other = dir ^ 1;

        const thisOpen = open[dir];
        const thisG = gScore[dir];
        const thisParent = parent[dir];
        const thisMove = moveTaken[dir];
        const otherG = gScore[other];
        const tgt = target[dir];
        const pdbs = dir === FWD ? fwdPDB : bwdPDB;

        const stateKey = thisOpen.pop();
        const g = thisOpen.poppedG;

        // Lazy deletion: a cheaper path to this state was queued afterwards, so
        // this stale entry is dropped. Checked before decoding to save work.
        if (g > (thisG.get(stateKey) ?? Infinity)) {
            continue;
        }

        expanded++;

        if (
            onProgress &&
            expanded % PROGRESS_INTERVAL === 0
        ) {
            onProgress(
                expanded,
                open[FWD].size() + open[BWD].size()
            );
        }

        decode(stateKey, state);

        const tentativeG = g + 1;

        for (let disk = 0; disk < diskCount; disk++) {

            const vec = actions[disk];

            for (let d = 0; d < 2; d++) {

                const direction = d === 0 ? 1 : -1;

                // Apply the move while folding the successor's key and its
                // heuristic distance in one pass; bail the instant a disk
                // leaves the legal 1..7 range.
                let nextKey = 0;
                let dist = 0;
                let perDisk = 0;
                let legal = true;

                for (let gi = 0; gi < numGroups; gi++) {
                    gk[gi] = 0;
                }

                for (let i = 0; i < diskCount; i++) {

                    const pos = state[i] + direction * vec[i];

                    if (pos < 1 || pos > 7) {
                        legal = false;
                        break;
                    }

                    nextKey += (pos - 1) * pow7[i];

                    const a = Math.abs(pos - tgt[i]);
                    dist += a;

                    const c = Math.ceil(a / maxChange[i]);
                    if (c > perDisk) {
                        perDisk = c;
                    }

                    // Fold this disk into every group key it contributes to.
                    const dg = diskGroups[i];
                    const dp = diskGroupPows[i];
                    for (let t = 0; t < dg.length; t++) {
                        gk[dg[t]] += (pos - 1) * dp[t];
                    }
                }

                if (!legal) {
                    continue;
                }

                if (tentativeG < (thisG.get(nextKey) ?? Infinity)) {

                    thisG.set(nextKey, tentativeG);
                    thisParent.set(nextKey, stateKey);
                    thisMove.set(nextKey, encodeMove(disk, direction));

                    const sumBound = Math.ceil(dist / maxMoveStrength);
                    let h = sumBound > perDisk ? sumBound : perDisk;

                    for (let g = 0; g < numGroups; g++) {
                        const d = pdbs[g][gk[g]];
                        if (d > h) {
                            h = d;
                        }
                    }

                    thisOpen.push(tentativeG + h, tentativeG, nextKey);

                    // If the opposite search has already reached this node, the
                    // two halves form a complete start->goal path; keep the best.
                    const otherCost = otherG.get(nextKey);

                    if (
                        otherCost !== undefined &&
                        tentativeG + otherCost < M
                    ) {
                        M = tentativeG + otherCost;
                        meetKey = nextKey;
                    }
                }
            }
        }
    }

    if (meetKey === -1) {
        return null;
    }

    // Reconstruct start -> meetKey from the forward search's parent links.
    const path = [];

    let key = meetKey;

    while (key !== startKey) {

        const move = moveTaken[FWD].get(key);

        path.push({
            disk: (move >> 1) + 1,
            direction: (move & 1) ? 1 : -1
        });

        key = parent[FWD].get(key);
    }

    path.reverse();

    // Append meetKey -> goal from the backward search. Each backward link
    // stored the move applied *toward the start* to reach the child; traversing
    // it in the goal-ward direction means walking the same undirected edge the
    // other way, so the recorded direction is negated.
    key = meetKey;

    while (key !== goalKey) {

        const move = moveTaken[BWD].get(key);

        path.push({
            disk: (move >> 1) + 1,
            direction: (move & 1) ? -1 : 1
        });

        key = parent[BWD].get(key);
    }

    return {
        moves: path,
        expanded
    };
}

// Export for environments that have a module system (e.g. a test runner),
// while staying a no-op in the browser / Worker global scope.
if (typeof module !== "undefined" && module.exports) {
    module.exports = { parseInput, PriorityQueue, solveLock };
}
