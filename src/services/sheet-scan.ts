import sharp from "sharp";
import jsQR from "jsqr";
import {bubble,edge,H,W,objectiveKey} from "./answer-sheet";
import type {Box,Card,Layout,Mark,Reading} from "@/lib/contracts/grading";
import type {DraftItem} from "@/lib/contracts/editable-paper";
import {ServiceError} from "./service-error";
import {readStudentMedia} from "./student-media-storage";

type Point={x:number;y:number};
const clamp=(v:number,limit:number)=>Math.max(0,Math.min(limit-1,Math.round(v)));
// iPhone scans can include the desk or even an underlying sheet in the margins.
// At the QR corner, prefer the registration mark belonging to the decoded card.
function corner(gray:Buffer,right:boolean,bottom:boolean,near?:Point):Point|null{
  const n=296,seen=new Uint8Array(n*n);
  const dark=(i:number)=>gray[(bottom?H-1-Math.floor(i/n):Math.floor(i/n))*W+(right?W-1-i%n:i%n)]<110;
  let best:Point|null=null,dist=Infinity;
  for(let i=0;i<seen.length;i++){
    if(seen[i]||!dark(i))continue;
    let a=n,b=n,c=0,d=0;const q=[i];seen[i]=1;
    for(let k=0;k<q.length;k++){
      const v=q[k],x=v%n,y=Math.floor(v/n);
      a=Math.min(a,x);c=Math.max(c,x);b=Math.min(b,y);d=Math.max(d,y);
      for(const w of [v-1,v+1,v-n,v+n]){
        if(w<0||w>=n*n||Math.abs(w%n-x)>1||seen[w]||!dark(w))continue;
        seen[w]=1;q.push(w);
      }
    }
    const width=c-a+1,height=d-b+1;
    if(width<16||height<16||width>38||height>38||Math.abs(width-height)>8||q.length<width*height*.72)continue;
    const x=(a+c)/2,y=(b+d)/2,delta=Math.hypot(x-(near?.x??edge),y-(near?.y??edge))+Math.abs(width-26)+Math.abs(height-26);
    if(delta<dist){dist=delta;best={x:right?W-1-x:x,y:bottom?H-1-y:y};}
  }
  return best;
}

// Perspective transform from the four printed registration marks to the photographed page.
function mapping(a:Point,b:Point,c:Point,d:Point){
  const dx=b.x-c.x,dy=b.y-c.y,ex=d.x-c.x,ey=d.y-c.y;
  const sx=a.x-b.x+c.x-d.x,sy=a.y-b.y+c.y-d.y,det=dx*ey-ex*dy;
  const g=(sx*ey-ex*sy)/det,h=(dx*sy-sx*dy)/det;
  return (x:number,y:number)=>{
    const u=(x-edge)/(W-2*edge),v=(y-edge)/(H-2*edge);
    const l=1+g*u+h*v;
    return {x:(a.x+((1+g)*b.x-a.x)*u+((1+h)*d.x-a.x)*v)/l,
      y:(a.y+((1+g)*b.y-a.y)*u+((1+h)*d.y-a.y)*v)/l};
  };
}
function rectify(gray:Buffer,near?:Point){
  const a=corner(gray,false,false),b=corner(gray,true,false,near),c=corner(gray,true,true),d=corner(gray,false,true);
  if(!a||!b||!c||!d)return null;
  const project=mapping(a,b,c,d),out=Buffer.alloc(W*H);
  for(let y=0;y<H;y++)for(let x=0;x<W;x++){
    const p=project(x,y);
    out[y*W+x]=gray[clamp(p.y,H)*W+clamp(p.x,W)];
  }
  return out;
}
function findCode(gray:Buffer){
  const w=456,h=394,pixels=new Uint8ClampedArray(w*h*4);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const value=gray[y*W+W-w+x],i=(y*w+x)*4;
    pixels[i]=pixels[i+1]=pixels[i+2]=value;pixels[i+3]=255;
  }
  const code=jsQR(pixels,w,h,{inversionAttempts:"dontInvert"});
  if(!code)return;
  const {topRightCorner:p,topLeftCorner:l}=code.location;
  const gap=(p.x-l.x)*.3;
  return {data:code.data,near:{x:w-p.x-gap,y:p.y-gap}};
}
function readOption(gray:Buffer,box:Box,item:DraftItem):Mark{
  let strong="",ambiguous=false;
  for(let i=0;i<box.options;i++){
    // Paper can curl between corners. Re-centre on the four printed edges,
    // never on the darkest patch (a tick or an erasure can be off-centre).
    const {x,y}=bubble(box,i);
    let peak=0,center=y*W+x;
    for(let dy=-12;dy<=12;dy++)for(let dx=-12;dx<=12;dx++){
      const at=(y+dy)*W+x+dx;
      let border=0;
      for(let v=-8;v<=8;v+=2)border+=510-gray[at+v*W-16]-gray[at+v*W+16];
      for(let u=-12;u<=12;u+=2)border+=510-gray[at-11*W+u]-gray[at+11*W+u];
      if(border>peak){peak=border;center=at;}
    }
    let ink=0;
    for(let v=-6;v<=6;v++)for(let u=-10;u<=10;u++)if(gray[center+v*W+u]<178)ink++;
    const fill=ink/273;
    if(peak<44*42)ambiguous=true;
    if(fill>=.62)strong+=String.fromCharCode(65+i);
    else if(fill>.04)ambiguous=true;
  }
  const unsure=ambiguous||strong.length!==1;
  return {no:box.no,answer:strong,score:unsure?null:strong===objectiveKey(item)?box.points:0,
    reason:unsure?"涂点不清、漏涂或多涂，请核对":"本机读卡 "+strong,uncertain:unsure,assistance:"unknown"};
}
export async function scanSheet(bytes:Buffer,code:string,roster:Card[],layout:Layout,items:DraftItem[]){
  const im=sharp(bytes,{limitInputPixels:40_000_000,failOn:"error"});
  const meta=await im.metadata().catch(()=>null);
  if(!meta?.width||!meta.height||!["jpeg","webp","png","heif"].includes(meta.format))throw new ServiceError("请上传清晰的答题卡照片或扫描 PDF",400);
  const photo=await im.autoOrient().flatten({background:"#fff"}).resize({width:2600,height:2600,fit:"inside",withoutEnlargement:true}).jpeg({quality:94}).toBuffer();
  const landscape=await sharp(photo).metadata().then(m=>m.width>m.height);
  let issue="无法读出卷号，请检查四角定位块和二维码";
  for(const rotation of (landscape?[90,270]:[0,180])){
    const raw=await sharp(photo).rotate(rotation).resize(W,H,{fit:"fill"}).greyscale().raw().toBuffer();
    const qr=findCode(raw);
    const aligned=rectify(raw,qr?.near);
    const data=qr?.data??(aligned?findCode(aligned)?.data:undefined);
    // Imported classroom packets still require an exact batch, random card token and page.
    const match=data?.match(/^Y1\.([A-F0-9]{8}|[A-Z0-9]+-[A-Z0-9]+)\.([A-F0-9]{16})\.([1-9][0-9]{0,2})$/)
      ??data?.match(/^ZG17\.LOCAL\.([A-Z0-9]+-[A-Z0-9]+)\.([A-F0-9]{16})\.([1-9][0-9]{0,2})$/);
    if(!match)continue;
    const card=roster.find(c=>c.token===match[2]),page=+match[3],boxes=layout[page-1];
    if(match[1]!==code||!card||!boxes){issue="卷号与本批不符，请移至正确批次";break;}
    const tiny=Math.min(meta.width,meta.height)<610;
    const reading:Reading={token:card.token,page,spare:card.spare,aligned:!!aligned,
      issue:!aligned?"定位块不全，需核对整页":tiny?"图片分辨率过低，请核对":"",
      marks:aligned&&!tiny?boxes.filter(b=>b.options>0).map(b=>readOption(aligned,b,items[b.no-1])):[]};
    const image=aligned?await sharp(aligned,{raw:{width:W,height:H,channels:1}}).jpeg({quality:96}).toBuffer():photo;
    return {reading,image};
  }
  const reading:Reading={token:null,page:null,issue,marks:[],aligned:false};
  return {reading,image:photo};
}

// Some previously saved scans used a mark on a sheet underneath. Repair only the
// displayed crop, and only if the same QR lands back at the printed corner.
async function cropSource(locator:string){
  const original=await readStudentMedia(locator);
  const {data,info}=await sharp(original).greyscale().raw().toBuffer({resolveWithObject:true});
  if(info.width!==W||info.height!==H||info.channels!==1)return original;
  const qr=findCode(data);
  const offset=(p:Point)=>Math.hypot(p.x-edge,p.y-edge);
  if(!qr||offset(qr.near)<26)return original;
  const aligned=rectify(data,qr.near);
  const check=aligned&&findCode(aligned);
  if(!aligned||check?.data!==qr.data||offset(check.near)>=26)return original;
  return sharp(aligned,{raw:{width:W,height:H,channels:1}}).png().toBuffer();
}

// Keep the name and code out of an ordinary grading crop. Unnamed cards get a separate identity strip.
export async function gradeCrop(locator:string,boxes:Box[],identity:boolean){
  const img=await cropSource(locator);
  const strips=[...(identity?[{top:145,height:55}]:[]),...boxes];
  if(!strips.length)throw new ServiceError("此页已在本机处理，无需传图",409);
  let top=0;
  const parts=await Promise.all(strips.map(async(b,i)=>{
    const pos=top;top+=b.height+8;
    const input=await sharp(img).extract({top:b.top,height:b.height,left:72,width:identity&&i===0?720:908}).png().toBuffer();
    return {input,top:pos,left:0};
  }));
  return sharp({create:{width:908,height:top,channels:3,background:'#fff'}}).composite(parts).jpeg({quality:90}).toBuffer();
}
