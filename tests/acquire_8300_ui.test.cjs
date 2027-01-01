// The page's OpticFilm 8300i acquisition (acquire8300 in ui.html), run without a browser against a stub driver.
const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs'),vm=require('node:vm');
for(const f of ['gl128.js','gl128_plans.js'])require(path.join(__dirname,'..',f));
const html=fs.readFileSync(path.join(__dirname,'..','ui.html'),'utf8');
const code=html.slice(html.indexOf('async function acquire8300('),html.indexOf('async function acquire(key'));
(async()=>{
  const scans=[],lamp=[];
  const ctx={Gl128,GL128_PLANS,dry:false,live:null,trace:[],traceMark:0,lampOnAt:1,positionKnown:true,performance:{now:()=>5},
    say(){},progress(){},setLamp(){},liveStart(){},liveDraw(){},checkCancel(){},lampSet:async on=>{ lamp.push(on); ctx.lampOnAt=null; },
    g128:{scan:async(plans,name)=>{ scans.push(name); return {data:new Uint8Array(plans[name].bytes>4e6?8:plans[name].bytes)}; }}};
  vm.createContext(ctx); vm.runInContext(code,ctx);
  const run=(key,o)=>vm.runInContext(`acquire8300('${key}',${JSON.stringify(o)},{})`,ctx);
  const pv=await run('prescan',{keepLamp:true});
  assert.equal(pv.profile.dpi,600); assert.deepEqual([...pv.profile.shifts],[0,2,4]); assert.equal(pv.calibrated,true);
  const full=await run('full',{keepLamp:true}); assert.deepEqual([full.profile.frames[0].pixels,full.profile.frames[0].lines],[5184,3625]);
  const low=await run('full1800',{keepLamp:true}); assert.equal(low.profile.dpi,1800); assert.deepEqual([...low.profile.shifts],[0,6,12]);
  const ir=await run('full-ir',{keepLamp:true}); assert.match(ir.profile.name,/8300i infrared \(3600 ppi\)/); assert.equal(ctx.lampOnAt,null);
  assert.deepEqual(scans,['preview','colour3600','colour1800','infrared3600']);
  await run('prescan',{keepLamp:false}); assert.deepEqual(lamp,[false]);
  await assert.rejects(()=>run('full7200',{}),/no such scan/);
  console.log('acquire 8300i tests passed');
})().catch(e=>{console.error(e);process.exit(1);});
