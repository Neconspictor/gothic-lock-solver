const { parseInput, PriorityQueue, solveLock } = require('./solver.js');

function solveLockStr(startState, actions) {
  const diskCount = startState.length;
  const goalKey = Array(diskCount).fill(4).join(",");
  const startKey = startState.join(",");
  if (startKey === goalKey) return { moves: [], expanded: 0 };
  let maxMoveStrength = 1;
  for (const vec of actions) { let s=0; for (const v of vec) s+=Math.abs(v); maxMoveStrength=Math.max(maxMoveStrength,s); }
  const heuristic = (st)=>{let d=0;for(const x of st)d+=Math.abs(x-4);return Math.ceil(d/maxMoveStrength);};
  const open=new PriorityQueue(); const gScore=new Map(); const parent=new Map(); const moveTaken=new Map();
  gScore.set(startKey,0); open.push({f:heuristic(startState),g:0,state:startState});
  let expanded=0;
  while(open.size()>0){
    const cur=open.pop(); const state=cur.state; const stateKey=state.join(",");
    if(cur.g>(gScore.get(stateKey)??Infinity))continue;
    expanded++;
    if(stateKey===goalKey){return {moves:[],expanded};}
    for(let disk=0;disk<diskCount;disk++)for(const direction of [1,-1]){
      const vec=actions[disk]; const next=[...state]; let legal=true;
      for(let i=0;i<diskCount;i++){next[i]+=direction*vec[i];if(next[i]<1||next[i]>7){legal=false;break;}}
      if(!legal)continue;
      const nextKey=next.join(","); const tg=cur.g+1;
      if(tg<(gScore.get(nextKey)??Infinity)){gScore.set(nextKey,tg);parent.set(nextKey,stateKey);moveTaken.set(nextKey,{disk:disk+1,direction});open.push({f:tg+heuristic(next),g:tg,state:next});}
    }
  }
  return null;
}

const input = `
1:1
2:7
3:1
4:7
5:1
6:7
7:1
8:7
1 -> 2-,3+
2 -> 1-,4+
3 -> 5-
4 -> 6+
5 -> 7-,8+
6 -> 8-
7 -> 1+
8 -> 2-
`;
const { startState, actions } = parseInput(input);

function bench(fn, label, runs) {
  for (let i=0;i<3;i++) fn(startState, actions);
  const t = process.hrtime.bigint();
  let exp = 0;
  for (let i=0;i<runs;i++) exp = fn(startState, actions).expanded;
  const ms = Number(process.hrtime.bigint()-t)/1e6;
  console.log(`${label.padEnd(22)}: ${(ms/runs).toFixed(2)} ms/run  (expanded=${exp})`);
}

const RUNS = 40;
bench(solveLockStr, 'string-keyed (old)', RUNS);
bench(solveLock,    'integer-keyed (new)', RUNS);
bench(solveLockStr, 'string-keyed (old)', RUNS);
bench(solveLock,    'integer-keyed (new)', RUNS);
