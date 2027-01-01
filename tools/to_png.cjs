const zlib=require('node:zlib');
// 16-bit little-endian RGB, 6 bytes per pixel, rows in order -> 8-bit PNG with a 1%..99% stretch per channel
function toPng(buf,w,h){
  const dv=new DataView(buf.buffer,buf.byteOffset,buf.byteLength), lim=[0,1,2].map(c=>{ const hist=new Uint32Array(65536);
    for(let i=c;i<w*h*3;i+=3)hist[dv.getUint16(i*2,true)]++; let a=0,lo=0,hi=65535; const n=w*h;
    for(let v=0;v<65536;v++){ a+=hist[v]; if(a>=n*0.01){ lo=v; break; } } a=0;
    for(let v=0;v<65536;v++){ a+=hist[v]; if(a>=n*0.99){ hi=v; break; } } return [lo,Math.max(hi,lo+1)]; });
  const raw=Buffer.alloc((w*3+1)*h);
  for(let y=0;y<h;y++){ raw[y*(w*3+1)]=0; for(let x=0;x<w;x++)for(let c=0;c<3;c++){
    const v=dv.getUint16(((y*w+x)*3+c)*2,true), [lo,hi]=lim[c]; raw[y*(w*3+1)+1+x*3+c]=Math.max(0,Math.min(255,Math.round((v-lo)/(hi-lo)*255))); } }
  const crcT=new Uint32Array(256).map((_,n)=>{ let c=n; for(let k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1; return c>>>0; });
  const crc=b=>{ let c=0xFFFFFFFF; for(const x of b)c=crcT[(c^x)&255]^(c>>>8); return (c^0xFFFFFFFF)>>>0; };
  const chunk=(t,d)=>{ const b=Buffer.concat([Buffer.from(t),d]), o=Buffer.alloc(4+b.length+4); o.writeUInt32BE(d.length,0); b.copy(o,4); o.writeUInt32BE(crc(b),4+b.length); return o; };
  const ihdr=Buffer.alloc(13); ihdr.writeUInt32BE(w,0); ihdr.writeUInt32BE(h,4); ihdr[8]=8; ihdr[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}
module.exports={toPng};
