/* GL128 driver for the OpticFilm 8300i. It replays the passes recorded from free trial software (gl128_plans.js, built by
   tools/build_gl128_plans.py) and computes only the calibration tables, from its own dark and white reads.
   Registers are written as on the other chips, with bRequest 0xA0; status is register 0x101. Every pass starts
   with the head at home and the scanner returns it there by itself. No DOM; the page injects the USB device
   (tests/gl128.test.cjs). The 600 ppi preview and the 1800 and 3600 ppi colour passes have run on hardware. The 7200 ppi colour pass and an
   earlier 3600 ppi infrared pass failed while reading the image (IOKit 0xe00002eb), leaving the scan running; the cause is
   not known, and the page offers neither. The other infrared passes have not run. */
(() => {
  const STATUS_VALUE=0x018E, STATUS_INDEX=0x0122, TRAILER=0x55;
  const MOTORENB=0x01, HOMESNR=0x08, BUFEMPTY=0x40;
  const SIGNAL=0x04;          // interrupt byte the scanner sends when the first forward move reaches its reference
  const CHUNK=61440;          // bulk read size, a multiple of the vendor's 10240
  const MAX_FEED=14000, MAX_SEEK=28292, MAX_SCAN_STEPS=16000;
  const DATA_MS=15000, IDLE_MS=60000;
  const hex=h=>Uint8Array.from(h.match(/../g)||[],b=>parseInt(b,16));
  const fromBase64=s=>typeof atob==='function'?Uint8Array.from(atob(s),c=>c.charCodeAt(0)):Uint8Array.from(Buffer.from(s,'base64'));

  // Refuses a plan before anything is sent: nothing may move in reverse, and no forward move or scan may be longer
  // than the recorded ones. Forward travel has no end-stop sensor.
  function checkPlan(plan){
    const r={}, refuse=why=>{ throw new Error('scan plan refused: '+why); };
    const ops=plan.ops||plan;
    ops.forEach((o,i)=>{
      const start=()=>{
        const power=r[0x02]&0x10, scan=r[0x01]&0x01, feed=(r[0x3D]<<16)|(r[0x3E]<<8)|r[0x3F];
        if(r[0x02]&0x04)refuse('it moves in reverse');
        if(!power)return;
        if(scan){
          const lines=(r[0x25]<<16)|(r[0x26]<<8)|r[0x27], dpiset=(r[0x2C]<<8)|r[0x2D];
          if(!(lines*2400/dpiset<=MAX_SCAN_STEPS))refuse(`a scan of ${lines} lines at DPISET ${dpiset} travels too far`);
        }else if(!(feed<=MAX_FEED))refuse(`a forward move of ${feed} steps is longer than any recorded one`);
      };
      if(o[0]==='o'&&o[2]===0x83){ const d=hex(o[4]); for(let k=0;k+1<d.length;k+=2){ r[d[k]]=d[k+1]; if(d[k]===0x0F&&d[k+1]===1)start(); } }
      if(o[0]==='seek'){
        const feed=(r[0x3D]<<16)|(r[0x3E]<<8)|r[0x3F];
        if(r[0x02]&0x04||!(feed<=MAX_SEEK)||!(o[1]>0&&o[1]<2000))refuse('unexpected first move');
        if(!stopAfter(ops,i).length)refuse('the first move has no stop sequence');
      }
    });
    return plan;
  }
  // The writes the free trial software used to halt the first move: everything between the signal and the next status wait.
  function stopAfter(ops,i){ const out=[]; for(let k=i+1;k<ops.length&&ops[k][0]==='o';k++)out.push(ops[k]); return out; }

  // The calibration table: per pixel and channel two u16, [offset, gain], offset = mean dark, gain = target*8192/mean
  // white (8192 before the white read). 8 unused bytes follow every 504 bytes of entries.
  function shadingTable(plan,dark,white){
    const n=plan.pixels*3, words=new Uint16Array(n*2), lines=128;
    const mean=(a,i)=>{ let s=0; for(let y=0;y<lines;y++){ const o=(y*n+i)*2; s+=a[o]|(a[o+1]<<8); } return s/lines; };
    for(let i=0;i<n;i++){
      words[2*i]=Math.round(mean(dark,i));
      words[2*i+1]=white?Math.min(65535,Math.round(plan.target[i%3]*8192/Math.max(1,mean(white,i)))):8192;
    }
    const bytes=new Uint8Array(words.buffer), table=new Uint8Array(plan.tableBytes);
    for(let src=0,dst=0;src<bytes.length;src+=504,dst+=512)table.set(bytes.subarray(src,src+504),dst);
    return table;
  }

  function create(dev,{sleep=ms=>new Promise(r=>setTimeout(r,ms)),now=()=>Date.now(),waitEvent}={}){
    const vendor=(request,value,index)=>({requestType:'vendor',recipient:'device',request,value,index});
    // One interrupt byte, or null after ms. The page must not have its own interrupt read pending meanwhile.
    // The helper has a timed read; WebUSB does not, so there a read stays pending until a later call collects it.
    let pending=null;
    const byteOf=r=>r.status!=='ok'?null:new Uint8Array(r.data.buffer||r.data,r.data.byteOffset||0,1)[0];
    const nextEvent=waitEvent||(async ms=>{
      if(dev.interruptIn)return byteOf(await dev.interruptIn(3,1,ms));
      pending=pending||dev.transferIn(3,1); let timer;
      const r=await Promise.race([pending,new Promise(done=>{ timer=setTimeout(()=>done(null),ms); })]); clearTimeout(timer);
      if(!r)return null;
      pending=null; return byteOf(r);
    });
    async function out(request,value,index,data){
      const r=await dev.controlTransferOut(vendor(request,value,index),data);
      if(r.status!=='ok')throw new Error('control write failed: 0x'+value.toString(16));
    }
    async function ctlIn(request,value,index,len){
      const r=await dev.controlTransferIn(vendor(request,value,index),len);
      if(r.status!=='ok'||r.data.byteLength!==len)throw new Error('control read failed: 0x'+value.toString(16));
      return new Uint8Array(r.data.buffer,r.data.byteOffset,len);
    }
    async function status(request=0xA0){
      const v=await ctlIn(request,STATUS_VALUE,STATUS_INDEX,2);
      if(v[1]!==TRAILER)throw new Error('status read returned an unexpected trailer');
      return v[0];
    }
    async function until(done,ms,what){
      const t=now();
      for(;;){ const s=await status(); if(done(s))return s; if(now()-t>ms)throw new Error(`timed out waiting for ${what} (status 0x${s.toString(16)})`); await sleep(10); }
    }
    async function bulkOut(data){ const r=await dev.transferOut(2,data); if(r.status!=='ok')throw new Error('bulk write failed'); }
    async function bulkIn(total,onChunk){
      const data=new Uint8Array(total);
      for(let got=0;got<total;){
        const left=total-got, n=left>=CHUNK?CHUNK:left>=512?left-left%512:left;
        const r=await dev.transferIn(1,n);
        if(r.status!=='ok'||r.data.byteLength!==n)throw new Error(`bulk read returned ${r.data?.byteLength??0} of ${n} bytes`);
        data.set(new Uint8Array(r.data.buffer,r.data.byteOffset,n),got); got+=n;
        if(onChunk)await onChunk(got,total,data);
      }
      return data;
    }
    // Waits for the reference signal. Earlier bytes (a leftover from the last pass, a button) are ignored.
    async function signal(started,expected){
      const limit=expected*1.5;
      while(now()-started<limit){
        const b=await nextEvent(Math.ceil(limit-(now()-started)));
        if(b===SIGNAL&&now()-started>expected*0.3)return true;
      }
      return false;
    }

    async function play(plan,{progress=()=>{},cancelled=()=>null}={}){
      const ops=plan.ops||plan, got={};
      let stop=null, reading=false;
      try{
        for(let i=0;i<ops.length;i++){
          const o=ops[i];
          switch(o[0]){
            case 'o': await out(o[1],o[2],o[3],hex(o[4])); break;
            case 'i': await ctlIn(o[1],o[2],o[3],o[4]); break;
            case 'out': await bulkOut(fromBase64(o[1])); break;
            case 'delay': await sleep(o[1]); break;
            case 'wait':
              if(o[1]==='data')await until(s=>!(s&BUFEMPTY),DATA_MS,'scan data');
              else await until(s=>!(s&MOTORENB),IDLE_MS,'the motor to finish');
              break;
            case 'seek':{
              stop=stopAfter(ops,i);
              const started=now(), seen=signal(started,o[1]);   // listen before the motor starts
              seen.catch(()=>{});
              await out(stop[0][1],0x83,0,hex('0f01'));
              if(!await seen)throw new Error('the scanner did not report the reference position');
              for(const s of stop)await out(s[1],s[2],s[3],hex(s[4]));
              i+=stop.length; stop=null;
              break; }
            case 'read': reading=o[2]==='image'; got[o[2]]=await bulkIn(o[1],o[2]==='image'?(n,total,data)=>cancelled()?undefined:progress(n,total,data):null); reading=false; break;
            case 'shade':{
              const table=shadingTable(plan,got.dark,o[1]==='white'?got.white:null), whole=table.length-table.length%512;
              await bulkOut(table.subarray(0,whole));
              if(whole<table.length){ const tail=new Uint8Array(512); tail.set(table.subarray(whole)); await bulkOut(tail); }
              break; }
            case 'park':
              await until(s=>!(s&MOTORENB)&&(s&HOMESNR),IDLE_MS,'the head to return home');
              await nextEvent(300);   // the end-of-pass signal, so that it cannot be taken for the next pass's
              break;
            default: throw new Error('unknown operation '+o[0]);
          }
        }
      }catch(e){
        if(stop){ try{ for(const s of stop)await out(s[1],s[2],s[3],hex(s[4])); }catch(_){} }
        throw new Error(e.message+(stop?': the motor was told to stop':reading?': the scan is still running, switch the scanner off and on':''));
      }
      return got.image;
    }
    async function boot(plans){ await play(checkPlan(plans.boot)); }
    // One pass ('preview', or 'colour'/'infrared' followed by 1800, 3600 or 7200). Cancelling is honoured before the first command; after that the
    // pass runs to the end (a scan cannot be aborted, and stopping between moves would strand the head), the data is
    // dropped, and the cancel is thrown once the head is home.
    async function scan(plans,name,{check=()=>{},progress}={}){
      const plan=checkPlan(plans[name]);
      check();
      const s=await status();
      if(s&MOTORENB)throw new Error('scan refused: the motor is already running');
      if(!(s&HOMESNR))throw new Error('scan refused: the head is not at home, and this driver cannot home it yet');
      await nextEvent(50);   // an interrupt endpoint that cannot be read fails here, before anything moves
      let cancel=null;
      const cancelled=()=>{ if(!cancel){ try{check();}catch(e){cancel=e;} } return cancel; };
      const data=await play(plan,{progress,cancelled});
      if(cancelled())throw cancel;
      return {data,pixels:plan.pixels,lines:plan.lines,dpi:plan.dpi};
    }
    const lamp=on=>out(0xA0,0x83,0,Uint8Array.of(0x03,on?0x30:0x20));   // the two values the recording uses
    return {boot,scan,status,lamp};
  }
  // The shape the page's preview and roll-saving code expects. Colour lines are 12 apart at 3600 ppi (2 measured at 600).
  function profile(plan,what){
    const k=plan.dpi/3600;
    return {name:`OpticFilm 8300i ${what}(${plan.dpi} ppi)`,dpi:plan.dpi,yres:plan.dpi,shifts:[0,12*k,24*k],mainFrame:0,
      frames:[{bytes:plan.bytes,pixels:plan.pixels,lines:plan.lines,regs:{},main:true}],scan:{seconds:{600:13,1800:20,3600:30,7200:120}[plan.dpi]},moves:[]};
  }
  globalThis.Gl128={create,checkPlan,shadingTable,profile,SIGNAL,HOMESNR};
})();
