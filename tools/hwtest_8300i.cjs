#!/usr/bin/env node
// First hardware tests for the OpticFilm 8300i (gl128.js). Close other scanning software and any OpenOptic page first: the helper
// must be running, but this script must be the only thing talking to the scanner.
//
//   node tools/hwtest_8300i.cjs            dry run: says what each step would do, touches nothing
//   node tools/hwtest_8300i.cjs check --go  READ ONLY: opens the scanner, reads its status, listens on the interrupt endpoint
//   node tools/hwtest_8300i.cjs boot --go   check, then the recorded startup (register and table writes, NO motor start)
//   node tools/hwtest_8300i.cjs preview --go  check, boot, ONE recorded 600 dpi preview pass; the head MOVES and returns
//                                            home by itself; writes captures/preview_8300i.raw and .png
//   node tools/hwtest_8300i.cjs colour3600 --go    the same with a colour pass: colour1800, colour3600 or colour7200 (28, 108, 431 MB)
//   node tools/hwtest_8300i.cjs infrared3600 --go  the same with an infrared pass (lamp off): infrared1800, 3600 or 7200
//   options: --port N (default 47600)
const path=require('node:path'), fs=require('node:fs');
for(const f of ['gl128.js','gl128_plans.js'])require(path.join(__dirname,'..',f));
const {toPng}=require('./to_png.cjs');
const PASSES=Object.keys(GL128_PLANS['8300i']).filter(k=>k!=='boot'), MODE=['check','boot',...PASSES].includes(process.argv[2])?process.argv[2]:'preview', GO=process.argv.includes('--go');
if(process.argv[2]&&!process.argv[2].startsWith('--')&&process.argv[2]!==MODE){ console.error('unknown mode; use check, boot or one of: '+PASSES.join(' ')); process.exit(1); }
const i=process.argv.indexOf('--port'), PORT=i>0?+process.argv[i+1]:47600;
const plans=GL128_PLANS['8300i'], hex=v=>'0x'+v.toString(16).padStart(2,'0');

async function connect(){
  const base=`http://127.0.0.1:${PORT}`;
  const page=await fetch(base+'/').catch(()=>{ throw new Error('the openoptic helper is not running on port '+PORT); });
  const token=/token:"([0-9a-f]+)"/.exec(await page.text())?.[1]; if(!token)throw new Error('no helper token on the page');
  const call=async(p,body)=>{ const r=await fetch(base+p,{method:'POST',headers:{'X-Token':token},body}); if(r.ok)return new Uint8Array(await r.arrayBuffer()); if(r.status===409)return null; throw new Error((await r.text()).trim()||('HTTP '+r.status)); };
  const info=JSON.parse(new TextDecoder().decode(await call('/api/open')));
  const q=o=>new URLSearchParams(o).toString(), reply=d=>d?{status:'ok',data:new DataView(d.buffer,d.byteOffset,d.byteLength)}:{status:'stall'};
  const dev={
    async controlTransferOut(s,data){ return {status:await call('/api/ctl?'+q({rt:0x40,req:s.request,val:s.value,idx:s.index}),data)?'ok':'stall'}; },
    async controlTransferIn(s,len){ return reply(await call('/api/ctl?'+q({rt:0xC0,req:s.request,val:s.value,idx:s.index,len}))); },
    async transferOut(ep,data){ return {status:await call('/api/bulk?'+q({ep:ep&0x7F}),data)?'ok':'stall'}; },
    async transferIn(ep,len){ return reply(await call('/api/bulk?'+q({ep:0x80|ep,len}))); },
    async interruptIn(ep,len,timeout){ const d=await call('/api/intr?'+q({ep:0x80|ep,len,timeout})); return d?.length?{status:'ok',data:d}:{status:'timeout'}; },
    close:()=>call('/api/close'),
  };
  return {info,dev};
}

(async()=>{
  for(const p of Object.values(plans))Gl128.checkPlan(p);
  const PASS=PASSES.includes(MODE)?MODE:null, p=plans[PASS||'preview'];
  console.log(`Mode: ${MODE}.`);
  console.log('  check    reads only: status register 0x101 and the interrupt endpoint.');
  if(MODE!=='check')console.log(`  boot     ${plans.boot.length} recorded startup operations; no motor start.`);
  if(PASS){
    console.log(`  ${PASS}  ${p.pixels} x ${p.lines} pixels. The head leaves home; the first move is stopped when the scanner signals`);
    console.log(`           (expected after ${p.seekMs} ms; stopped anyway after ${Math.round(p.seekMs*1.5)} ms, and the run fails), then it moves on, scans and returns home.`);
    console.log('  KEEP A HAND ON THE POWER SWITCH. If you hear grinding, switch the scanner off. Ctrl+C is ignored once the pass starts.');
  }
  if(!GO){ console.log('\nDry run only. Nothing was sent. Add --go to do it.'); return; }
  const {info,dev}=await connect();
  try{
    console.log(`\nopened: product ${hex(info.productId)}, bcdDevice ${hex(info.bcdDevice)}, ${info.backend}`);
    if(info.productId!==0x181F||info.bcdDevice!==0x0702)throw new Error('not an OpticFilm 8300i (07b3:181f, bcdDevice 7.02): refusing');
    // every capability a pass needs is tried before anything that could start the motor
    const byte=await dev.interruptIn(3,1,100);
    console.log('interrupt endpoint: readable'+(byte.status==='ok'?`, had a byte waiting: ${hex(byte.data[0])}`:''));
    const g=Gl128.create(dev), s=await g.status();
    console.log(`status 0x101 = ${hex(s)}: ${s&0x08?'head at home':'head NOT at home'}, motor ${s&0x01?'RUNNING':'idle'}`);
    if(MODE==='check'){ console.log('\nCHECK DONE: nothing was written.'); return; }
    if(s&0x01)throw new Error('the motor is running: refusing');
    console.log('running the startup sequence...'); await g.boot(plans);
    const after=await g.status(); console.log(`status after startup ${hex(after)}`);
    if(MODE==='boot'){ console.log('\nBOOT DONE: no motor start was sent.'); return; }
    process.on('SIGINT',()=>console.log('\n(ignoring Ctrl+C: stopping now could leave the motor running. Use the power switch if you must.)'));
    console.log(PASS+' pass...'); const t0=Date.now(); let last=-1;
    const r=await g.scan(plans,PASS,{progress:(n,total)=>{ const q=Math.floor(n/total*4); if(q!==last){ last=q; console.log(`  ${q*25}%`); } }});
    const words=new Uint16Array(r.data.buffer), mean=c=>{ let sum=0; for(let k=c;k<words.length;k+=3)sum+=words[k]; return Math.round(sum/(words.length/3)); };
    const out=path.join(__dirname,'..','captures'); fs.mkdirSync(out,{recursive:true});
    fs.writeFileSync(path.join(out,PASS+'_8300i.raw'),r.data); fs.writeFileSync(path.join(out,PASS+'_8300i.png'),toPng(r.data,r.pixels,r.lines));
    console.log(`  ${((Date.now()-t0)/1000).toFixed(1)} s; mean R ${mean(0)}, G ${mean(1)}, B ${mean(2)}; status ${hex(await g.status())}`);
    console.log(`\n${PASS.toUpperCase()} PASSED. Open captures/${PASS}_8300i.png (slight colour fringes are expected: the colour lines are not aligned in this raw file).`);
  }catch(e){ console.error('\nFAILED:',e.message); process.exitCode=1; }
  finally{ try{ await dev.close(); }catch{} }
})().catch(e=>{ console.error(e.message); process.exit(1); });
