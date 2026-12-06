const path=require('path'),fs=require('fs');
const DIR=path.resolve('engine');
const factory=require(path.join(DIR,'rapfi-single-simd128.js'));
const toAB=(b)=>{const u=new Uint8Array(b);return u.buffer.slice(u.byteOffset,u.byteOffset+u.byteLength);};
const wasmBuf=toAB(fs.readFileSync(path.join(DIR,'rapfi-single-simd128.wasm')));
const dataBuf=toAB(fs.readFileSync(path.join(DIR,'rapfi-single-simd128.data')));
let lines=[];
const ModulePromise=factory({
  wasmBinary: wasmBuf,
  getPreloadedPackage:(name,size)=> /\.data$/.test(name)?dataBuf:null,
  locateFile:(p)=>path.join(DIR,p),
  onReceiveStdout:(l)=>lines.push(l),
  onReceiveStderr:()=>{}, setStatus:()=>{}, noExitRuntime:true
});
let Module=null;
function cmd(c){ Module.sendCommand(c); }
async function wait(ms){ return new Promise(r=>setTimeout(r,ms)); }
async function analyze(boardMoves, label){
  lines=[];
  cmd('INFO RULE 0'); cmd('TIMEOUT_TURN 1500'); cmd('INFO SHOW_DETAIL 2');
  cmd('START 15');
  let b='BOARD';
  boardMoves.forEach(m=>{b+=' '+m.join(',');});
  b+=' DONE';
  cmd(b);
  await wait(2500);
  const win=lines.filter(l=>/^(INFO )?(WINRATE|EVAL|BESTLINE|DEPTH|NODES)/.test(l)).slice(-8);
  console.log('\n===',label,'===');
  console.log(win.join('\n')||'(no info) '+lines.slice(-8).join('|'));
}
(async()=>{
  Module=await ModulePromise;
  console.log('booted, sendCommand?',typeof Module.sendCommand);
  await wait(600);
  await analyze([[7,7,1]],'单黑子H8·轮到白');
  await analyze([[7,7,2]],'单白子H8·轮到黑');
  process.exit(0);
})();
