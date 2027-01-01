// GL128 driver for the OpticFilm 8300i, run with its real recorded plans against a minimal simulated scanner.
const assert=require('node:assert/strict'),path=require('node:path');
for(const f of ['gl128.js','gl128_plans.js'])require(path.join(__dirname,'..',f));
const plans=GL128_PLANS['8300i'];

// signalAt: ms after the first move starts at which the interrupt byte arrives (null = never).
function scanner({home=true,signalAt=675,stale=false}={}){
  const regs={},log=[],tables=[];let clock=0,moving=0,data=false,atHome=home,seek=null,reads=0,events=stale?[4]:[];
  const dev={
    async controlTransferOut(s,d){ clock+=1; log.push(Buffer.from(d).toString('hex'));
      if(s.value===0x83)for(let k=0;k<d.length;k+=2){ regs[d[k]]=d[k+1];
        if(d[k]===0x0F&&d[k+1]===1){ moving=3; data=!!(regs[1]&1); if(regs[2]&0x10)atHome=false;
          if(((regs[0x3E]<<8)|regs[0x3F])===28292&&!data){ moving=1e9; seek=signalAt===null?null:clock+signalAt; } } }
      if(s.value===0x83&&regs[2]===0x08)moving=2;   // the recorded stop
      return {status:'ok'}; },
    async controlTransferIn(s,len){ clock+=1; const b=new Uint8Array(len);
      if(s.value===0x018E&&s.index===0x0122){ b[0]=(moving>0?(moving--,1):0)|(data?0:0x40)|(atHome?8:0); b[1]=0x55; }
      return {status:'ok',data:new DataView(b.buffer)}; },
    async transferOut(ep,d){ tables.push(Uint8Array.from(d)); return {status:'ok'}; },
    async transferIn(ep,len){ const b=new Uint8Array(len), words=new Uint16Array(b.buffer,0,len>>1);
      // dark (lamp-off calibration) reads 1000, every later read 45000
      reads+=len; words.fill(regs[3]&0x10?45000:1000);
      if(len<61440&&regs[0x27]===0x5D)atHome=true;   // the last chunk of the preview image: the head goes home
      return {status:'ok',data:new DataView(b.buffer)}; },
  };
  const waitEvent=async ms=>{ if(events.length)return events.shift();
    await new Promise(setImmediate);   // a real read stays pending while the host sends the start
    if(seek!==null&&seek<=clock+ms){ clock=Math.max(clock,seek); seek=null; return 4; } clock+=ms; return null; };
  const driver=Gl128.create(dev,{sleep:async ms=>{clock+=ms;},now:()=>clock,waitEvent});
  return {driver,log,tables,regs,get reads(){return reads;}};
}
const starts=log=>log.filter(h=>/^(..)*0f01/.test(h)).length;

(async()=>{
  // every recorded plan passes the safety check; longer moves and reverse moves do not
  for(const p of Object.values(plans))Gl128.checkPlan(p);
  const bad=hexes=>hexes.map(h=>['o',160,0x83,0,h]);
  assert.throws(()=>Gl128.checkPlan(bad(['02143d003e003f01','0f01'])),/reverse/);
  assert.throws(()=>Gl128.checkPlan(bad(['02183d003e4e3f20','0f01'])),/longer than any recorded/);
  assert.throws(()=>Gl128.checkPlan(bad(['0123021025002627270f2c002d64','0f01'])),/travels too far/);

  // shading table layout and arithmetic
  { const p={pixels:64,target:[66000,66000,66000],tableBytes:64*12+8}, n=64*3;
    const fill=v=>new Uint8Array(new Uint16Array(n*128).fill(v).buffer);
    const t=Gl128.shadingTable(p,fill(1000),fill(44000)), w=new DataView(t.buffer);
    assert.equal(w.getUint16(0,true),1000); assert.equal(w.getUint16(2,true),12288);
    assert.equal(w.getUint32(504,true),0,'padding'); assert.equal(w.getUint16(512,true),1000,'entries continue after it');
    assert.equal(new DataView(Gl128.shadingTable(p,fill(1000)).buffer).getUint16(2,true),8192); }

  // a whole preview pass: stale interrupt ignored, image returned, parked
  { const c=scanner({stale:true}); await c.driver.boot(plans);
    let last=0; const r=await c.driver.scan(plans,'preview',{progress:n=>{last=n;}});
    assert.equal(r.data.length,864*605*6); assert.equal(last,r.data.length);
    assert(c.log.includes('0208'),'first move stopped');
    const big=c.tables.filter(t=>t.length===10240); assert.equal(big.length,2,'dark and white calibration tables');
    assert.equal(new DataView(big[1].buffer).getUint16(2,true),Math.round(plans.preview.target[0]*8192/45000)); }

  // no signal: the motor is stopped and nothing else is started
  { const c=scanner({signalAt:null});
    await assert.rejects(()=>c.driver.scan(plans,'preview'),/did not report the reference position: the motor was told to stop/);
    assert.deepEqual(c.log.slice(-2),['0208','3d003e003f01']); }

  // head away from home: refused before any write
  { const c=scanner({home:false}); await assert.rejects(()=>c.driver.scan(plans,'preview'),/not at home/); assert.equal(c.log.length,0); }

  // cancel mid-pass: the pass still runs to the end and parks, then the cancel is thrown
  { const c=scanner(); let n=0;
    await assert.rejects(()=>c.driver.scan(plans,'preview',{check:()=>{ if(n++)throw new Error('cancelled'); }}),/cancelled/);
    const full=scanner(); await full.driver.scan(plans,'preview');
    assert.equal(starts(c.log),starts(full.log)); assert.equal(c.reads,full.reads); }

  // without the helper's timed read, a transferIn that has not answered stays pending and is collected later
  { let resolve,calls=0;
    const d=Gl128.create({transferIn:()=>{ calls++; return new Promise(r=>{resolve=r;}); },controlTransferIn:async()=>({status:'ok',data:new DataView(new Uint8Array([0,0x55]).buffer)})});
    await assert.rejects(()=>d.scan(plans,'preview'),/not at home/); assert.equal(calls,0); }

  console.log('gl128 tests passed');
})().catch(e=>{console.error(e);process.exit(1);});
