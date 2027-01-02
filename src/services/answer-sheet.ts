import QR from "qrcode-generator";
import {paperCode,type DraftItem} from "@/lib/contracts/editable-paper";
import type {Box,Card,Layout} from "@/lib/contracts/grading";
import {renderDocumentFile} from "./bank-pdf";
import {ServiceError} from "./service-error";

// Five drawing units per mm. The four registration marks are the entire scan coordinate system.
export const W=1050,H=1485,edge=45;
export const bubble=(box:Box,index:number)=>({x:230+index*92,y:box.top+48});
export function objectiveKey(item:DraftItem){
  const key=item.answer.trim().toUpperCase();
  const n=item.options.length;
  if(n<2||n>8||!/^[A-H]$/.test(key)||key.charCodeAt(0)-65>=n||item.partPoints.length>1)return null;
  // Do not auto-mark a non-standard option order or an item requiring an explanation.
  if(/说明理由|写出理由|解释原因|并说明|简述理由|多选/.test(item.stem))return null;
  if(item.options.some((v,i)=>{
    const m=v.trim().match(/^([A-H])[.．、)）]/i);
    return m&&m[1].toUpperCase()!==String.fromCharCode(65+i);
  }))return null;
  return key;
}
export function answerLayout(items:DraftItem[]):Layout{
  if (!items.length) throw new ServiceError("请先在题集中加入题目，再生成答题卡",400);
  const pages:Layout=[[]];
  let y=263;
  items.forEach((it,i)=>{
    const options=objectiveKey(it)?it.options.length:0;
    const height=options?80:Math.max(146,54+Math.max(it.lines,it.partPoints.length,2)*34);
    if(y+height>1394){pages.push([]);y=263;}
    pages[pages.length-1].push({no:i+1,top:y,height,options,points:it.points,partPoints:it.partPoints});
    y+=height+9;
  });
  // Distribute spare space to handwriting boxes, keeping every card in the batch identical.
  for(const page of pages){
    const extra=Math.floor(Math.max(0,1388-page.at(-1)!.top-page.at(-1)!.height)/Math.max(1,page.filter(b=>!b.options).length));
    let dy=0;
    for(const box of page){box.top+=dy;if(!box.options){box.height+=extra;dy+=extra;}}
  }
  return pages;
}
const escape=(s:string)=>s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const clip=(s:string,n:number)=>escape(s.length>n?s.slice(0,n-1)+"…":s);
function qr(value:string){
  const code=QR(0,"M");code.addData(value);code.make();
  const n=code.getModuleCount();
  let path="";
  for(let y=0;y<n;y++)for(let x=0;x<n;x++)if(code.isDark(y,x))path+="M"+x+" "+y+"h1v1h-1z";
  return '<svg x="813" y="58" width="172" height="172" viewBox="-4 -4 '+(n+8)+' '+(n+8)+'"><path d="'+path+'"/></svg>';
}
export function drawCard(batch:{paperId?:string;code:string;title:string;className:string},card:Card,page:Box[],number:number,total:number,titles:string[]=[]){
  const parts=['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1050 1485" font-family="PingFang SC, Noto Sans CJK SC, sans-serif">',
    '<rect fill="#fff" width="1050" height="1485"/>'];
  const text=(x:number,y:number,s:string,size=19,bold=false)=>parts.push('<text x="'+x+'" y="'+y+'" font-size="'+size+'" font-weight="'+(bold?700:400)+'">'+s+'</text>');
  for(const x of [edge,W-edge])for(const y of [edge,H-edge])
    parts.push('<rect x="'+(x-13)+'" y="'+(y-13)+'" width="26" height="26"/>');
  text(77,87,"叶儿粑   /   统一答题卡     ·     "+(batch.paperId?paperCode(batch.paperId)+"  ·  ":"")+batch.code+"     /     "+number+"  /  "+total+" 页",18,true);
  text(77,135,clip(batch.title,23),30,true);
  if(card.spare){
    text(77,177,"备用卡   /   "+clip(batch.className,7),18,true);
    text(292,177,"姓名  _________________",19);
    text(542,177,"学号  _________________",19);
  }else text(77,177,clip(batch.className,12)+"　"+clip(card.name,9)+"　"+clip(card.number,16),21,true);
  text(77,222,"请核对姓名，选项框涂满涂黑，解答写在题框内。扫描时保留四角黑块。",18);
  parts.push(qr("Y1."+batch.code+"."+card.token+"."+number));
  for(const b of page){
    const y=b.top;
    parts.push('<rect x="74" y="'+y+'" width="902" height="'+b.height+'" rx="6" fill="white" stroke="#565b60" stroke-width="1.6"/>');
    text(91,y+34,String(b.no).padStart(2,"0"),24,true);text(91,y+60,b.points+" 分",16);
    parts.push('<path d="M161 '+y+'v'+b.height+'" stroke="#94999f"/>');
    const label=titles[b.no-1];
    if(label){
      const room=b.partPoints.length?Math.max(0,41-b.partPoints.length*7):32;
      if(b.options||room>2)text(b.options?608:954-Math.min(label.length,room)*18,y+(b.options?49:26),
        clip(label,b.options?14:room),b.options?22:16,true);
    }
    if(b.options){
      for(let i=0;i<b.options;i++){
        const p=bubble(b,i);
        text(p.x-7,y+26,String.fromCharCode(65+i),18,true);
        parts.push('<rect x="'+(p.x-16)+'" y="'+(p.y-11)+'" width="32" height="22" stroke="#111" stroke-width="2" fill="none"/>');
      }
    }else{
      if(b.partPoints.length)text(179,y+26,clip(b.partPoints.map((v,i)=>'('+ (i+1) +') '+v+' 分').join('　'),49),15);
      for(let line=y+69;line<y+b.height-10;line+=43)
        parts.push('<path d="M181 '+line+'h772" stroke="#d7dce1" stroke-dasharray="4 4"/>');
    }
  }
  text(76,1438,"卷号 "+batch.code+"     /     卡号 "+card.token.slice(0,6)+"     ·     请勿折叠二维码或在定位点附近书写",17);
  text(891,1438,number+" / "+total,18,true);
  parts.push("</svg>");
  return parts.join("");
}
export function renderCards(batch:{code:string;title:string;className:string},cards:Card[],layout:Layout,titles:string[]=[]){
  if(!cards.length||cards.length*layout.length>400)throw new ServiceError("一次最多生成 400 页，请分组下载",400);
  const sheets=cards.flatMap(card=>layout.map((boxes,i)=>drawCard(batch,card,boxes,i+1,layout.length,titles)));
  return renderDocumentFile({mode:"sheets",sheets});
}
