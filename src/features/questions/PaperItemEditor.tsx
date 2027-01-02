"use client";

import {selectPromptParts} from "@/lib/question-bank/prompt-outline";
import {useState} from "react";
import {ArrowDown,ArrowUp,Check,Copy,CopyPlus,FilePlus2,Scissors,Trash2} from "lucide-react";
import {draftPrompt,itemRefs,type DraftItem,type DraftView,paperKinds} from "@/lib/contracts/editable-paper";
import { privateItemText } from "@/lib/question-bank/prompt-safety";
import { TextBlock } from "./QuestionContent";
import css from "./PaperEditor.module.css";

const numberPattern=/(?:^|\n)\s*[(（](\d{1,2})[)）]/g;
function splitParts(text:string){
  const hits=Array.from(text.matchAll(numberPattern));
  return {intro:text.slice(0,hits[0]?.index),parts:hits.map((h,n)=>({no:h[1],text:text.slice(h.index!+h[0].length,hits[n+1]?.index).trim()}))};
}
function extract(text:string,nos:string[],renumber:boolean){
  const {parts}=splitParts(text.replace(/(^|[\s;；。])(?=[(（]\d{1,2}[)）])/g,"$1\n"));
  return parts.filter(p=>nos.includes(p.no)).map((p,n)=>"（"+(renumber?n+1:p.no)+"）"+p.text).join("\n");
}

export function PaperBlock({item,previous,position,student,sources,printSource=true,approved=false}:{approved?:boolean;item:DraftItem;previous?:DraftItem;position:number;student:boolean;sources:DraftView["sources"];printSource?:boolean}){
  if(student && privateItemText(item))
    return <p role="alert">第 {position} 题题面疑有答案或个人信息，请返回教师版修订。</p>;
  const refs=itemRefs(item).map(s=>sources[s.versionId]).filter(Boolean);
  const prompt=refs.flatMap(s=>s.images);
  const answers=prompt.concat(refs.flatMap(s=>s.answerImages));
  const text=(value:string,teacher=false)=><TextBlock text={value} allowed={teacher?answers:prompt}/>;
  const {stem, options}=draftPrompt(item,sources,previous);
  return <div className="question-container">
    <div className="question-block">
      <div className="question-title-container">
        <strong className="question-num">{position}.</strong>
        <strong>{item.title}</strong>
        {!student&&<span className="question-type">{paperKinds[item.kind]}</span>}
        <span className={css.score}>{item.provisionalPoints&&!approved?"暂定 ":""}{item.points} 分 {item.partPoints.length>0&&"（"+item.partPoints.join(" + ")+"）"}</span>
      </div>
      {!student&&item.topNote&&<div className={css.memo}>教法备注　{text(item.topNote,true)}</div>}
      <div className="stem-container"><div className="stem-item">
        <div className="stem-info">{text(stem)}</div>
        <div className="options-img-container"><div className="options-container">
          {options.map(({key,text:value},n)=>{
            return <div className={"option-item options-item "+(["","one","two","three","four"][item.columns])} key={n}>
              {key && <span className="option-title">{key}.</span>}<div className="option-info">{text(value)}</div></div>;
          })}
        </div></div>
      </div></div>
      {student?<div className="answer-area-container">{Array.from({length:item.lines},(_,i)=><div key={i} className={"answer-row "+(item.spaceStyle==="grid"?"block":item.spaceStyle)}/>)}</div>:
      <div className="answer-block">
        <div className="answer-container"><b>答案</b><div className="answer-item"><div className="single-answer">{text(item.answer||"答案待补",true)}</div></div></div>
        {item.analysis&&<div className="analysis-item"><b>解析</b><div className="analysis-content">{text(item.analysis,true)}</div></div>}
        {item.note&&<div className={css.memo}>教法备注　{text(item.note,true)}</div>}
        {printSource&&itemRefs(item).map((ref,n)=><div key={n} className={css.source}>{sources[ref.versionId]?.locations[0]??"题库原题"}　v{sources[ref.versionId]?.version}　{ref.part}</div>)}
      </div>}
    </div>
  </div>;
}

function EditableText({label,value,rows,update}:{label:string;value:string;rows:number;update:(text:string)=>void}){
  return <label>{label}<textarea aria-label={label} rows={rows} value={value} onChange={e=>update(e.target.value)}/></label>;
}

const toScript=(text:string,upper:boolean)=>{
  const chars="0123456789+-";
  const replacement=upper?"⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻":"₀₁₂₃₄₅₆₇₈₉₊₋";
  return [...text].map(t=>chars.includes(t)?replacement[chars.indexOf(t)]:t).join("");
};

export function PaperItemEditor({initial,sources,adapt,onApply,onClose}:{initial:DraftItem;sources:DraftView["sources"];adapt:boolean;onApply:(v:DraftItem,insert:boolean)=>void;onClose:()=>void}){
  const [item,set]=useState({...initial,...(adapt&&(initial.sources.length||initial.candidateRef)?{kind:"adapted" as const}:{})});
  const patch=(changes:Partial<DraftItem>)=>set(old=>({...old,...changes}));
  const source=itemRefs(item)[0],original=source&&sources[source.versionId];
  const {intro,parts:oldParts}=splitParts(original?.stem??"");
  const declared=original?.outline?selectPromptParts(original).asks:[];
  const parts=declared.length?declared.map(a=>({no:a.part,text:a.text})):oldParts;
  const [selected,choose]=useState<string[]>([]);
  const [renumber,renum]=useState(true);
  const [help,message]=useState("");
  const [field,select]=useState<HTMLTextAreaElement|null>(null);
  const [points,updatePoints]=useState(item.partPoints.join("、"));
  function insert(value:string,upper?:boolean){
    if(!field?.isConnected){message("先点进题干、选项、答案或解析，再插入。");return}
    const {selectionStart:a,selectionEnd:b}=field;
    if(upper!==undefined&&a===b){message("请先选中数字或正负号。");return}
    const chars=upper===undefined?value:toScript(field.value.slice(a,b),upper);
    const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")?.set;
    setter?.call(field,field.value.slice(0,a)+chars+field.value.slice(b));
    field.dispatchEvent(new Event("input",{bubbles:true}));
    field.focus();field.setSelectionRange(a+chars.length,a+chars.length);message("");
  }
  function pick(){
    if(!original||!selected.length||!source)return;
    const nos=parts.filter(p=>selected.includes(p.no)).map(p=>p.no);
    if(declared.length){
      const result=selectPromptParts(original,nos);
      const part=nos.join("、");
      patch({kind:"excerpt",...(item.candidateRef?{candidatePart:part}:{sources:[{...source,part}]}),
        stem:result.stem,options:[],answer:"",analysis:"",partPoints:[],points:1,provisionalPoints:true});
      updatePoints("");
      message(result.incomplete?"材料引用不齐，已保留整题，请核对需要的部分。":"已保留相关材料和前问，沿用原编号。请核对分值并补充本问答案。");
      return;
    }
    const answer=extract(original.answer,nos,renumber),analysis=extract(original.analysis,nos,renumber);
    const part=nos.map(i=>"（"+i+"）").join("");
    patch({kind:"excerpt",...(item.candidateRef?{candidatePart:part}:{sources:[{...source,part}]}),
      stem:[intro.trim(),extract(original.stem,nos,renumber)].filter(Boolean).join("\n"),options:[],answer,analysis,partPoints:[],points:1,provisionalPoints:true});
    updatePoints("");
    message("已保留共用题干和所选小问。请核对图文、分值和答案，没有明确分问的解析已留空。");
  }
  function apply(insertAfter:boolean){
    const list=points.trim()?points.split(/[、,，\s+]+/).filter(Boolean).map(Number):[];
    if(list.some(x=>!Number.isFinite(x)||x<0||x%0.5)){message("分值请用非负的整数或半分。");return}
    if(!item.stem.trim()){message("请先填写题干。");return}
    const changed=["stem","answer","analysis","options"].some(k=>JSON.stringify(item[k as keyof DraftItem])!==JSON.stringify(initial[k as keyof DraftItem]));
    const kind=item.kind==="bank"&&(changed||insertAfter)?"adapted":item.kind;
    onApply({...item,kind,options:item.options.filter(x=>x.trim()),partPoints:list,
      provisionalPoints:list.length?undefined:item.provisionalPoints,
      points:list.length?list.reduce((a,b)=>a+b,0):item.points},insertAfter);
  }
  return <div className={css.edit} onFocus={e=>{if(e.target instanceof HTMLTextAreaElement)select(e.target)}}>
    <div className={css.editHead}><strong>{adapt?"改编题目":"编辑本卷题目"}</strong><button onClick={onClose}>取消</button></div>
    <div className={css.formRow}>
      <label>分组<input placeholder="如 基础检测" value={item.section} onChange={e=>patch({section:e.target.value})}/></label>
      <label>题名<input value={item.title} onChange={e=>patch({title:e.target.value})}/></label>
      <label>分值<input type="number" min="0" max="1000" step=".5" disabled={!!points.trim()} value={item.points} onChange={e=>patch({points:Number(e.target.value),provisionalPoints:undefined})}/></label>
      {item.provisionalPoints&&!points.trim()&&<button type="button" onClick={()=>patch({provisionalPoints:undefined})}>采用暂定的 {item.points} 分</button>}
      <label>各问分值<input placeholder="如 1、2" value={points} onChange={e=>updatePoints(e.target.value)}/></label>
    </div>
    {original&&parts.length>0&&<details><summary><Scissors size={14}/> 选取小问 · {parts.length} 问</summary>
      {parts.map(p=><label className={css.pick} key={p.no}><input type="checkbox" checked={selected.includes(p.no)} onChange={e=>choose(e.target.checked?[...selected,p.no]:selected.filter(n=>n!==p.no))}/><span>{declared.length?p.no+" · ":"（"+p.no+"）"}{p.text.slice(0,112)}</span></label>)}
      <div className={css.row}>{declared.length?<small>保留原编号、所需材料与前问</small>:<label><input type="checkbox" checked={renumber} onChange={e=>renum(e.target.checked)}/> 重新编号</label>}<button disabled={!selected.length} onClick={pick}>保留选中的小问</button></div>
    </details>}
    <div className={css.inlineBar} onMouseDown={e=>e.preventDefault()}>
      <button onClick={()=>insert("",false)}>下标 x₂</button><button onClick={()=>insert("",true)}>上标 x²</button>
      {["→","⇌","↑","↓","△","·","____"].map(t=><button key={t} onClick={()=>insert(t)}>{t}</button>)}
      <button onClick={()=>insert("| 反应前 | 反应后 |\n| --- | --- |\n|  |  |")}>插入表格</button>
    </div>
    <EditableText label="题干" rows={5} value={item.stem} update={stem=>patch({stem})}/>
    {item.candidateRef&&original&&<div className={css.row}>
      <label>原题小问<input value={item.candidatePart??""} placeholder="整题" onChange={e=>patch({candidatePart:e.target.value||undefined,kind:e.target.value?"excerpt":"adapted"})}/></label>
      <button onClick={()=>patch({stem:original.stem,options:original.options})}>恢复候选文字</button>
      {original.images.map((id,n)=><button key={id} onMouseDown={e=>e.preventDefault()} onClick={()=>insert("![]("+id+")")}>插入原图 {n+1}</button>)}
    </div>}
    {item.sources.map((s,n)=><div className={css.row} key={n}>
      <label>原题第几问<input value={s.part??""} placeholder="整题" onChange={e=>patch({kind:item.kind==="bank"&&e.target.value?"excerpt":item.kind,sources:item.sources.map((x,k)=>n===k?{...x,part:e.target.value}:x)})}/></label>
      {[...(sources[s.versionId]?.images??[]),...(sources[s.versionId]?.answerImages??[])].map((id,j)=>
        <button key={id} onMouseDown={e=>e.preventDefault()} onClick={()=>insert("![]("+id+")")}>插入{sources[s.versionId]?.images.includes(id)?"题图":"解析图"} {j+1}</button>)}
    </div>)}
    <EditableText label="选项（每行一项）" rows={Math.min(8,Math.max(2,item.options.length))} value={item.options.join("\n")} update={v=>patch({options:v.split("\n")})}/>
    <div className={css.formRow}>
      <label>选项排列<select value={item.columns} onChange={e=>patch({columns:+e.target.value})}>{[1,2,3,4].map(i=><option key={i} value={i}>每行 {i} 项</option>)}</select></label>
      <label>作答行数<input type="number" min="0" max="20" value={item.lines} onChange={e=>patch({lines:+e.target.value})}/></label>
      <label>作答区<select value={item.spaceStyle} onChange={e=>patch({spaceStyle:e.target.value as DraftItem["spaceStyle"]})}><option value="blank">留白</option><option value="line">横线</option><option value="grid">方格</option></select></label>
      <label><input type="checkbox" checked={item.pageBreak} onChange={e=>patch({pageBreak:e.target.checked})}/> 题前分页</label>
    </div>
    <EditableText label="答案" rows={2} value={item.answer} update={answer=>patch({answer})}/>
    <EditableText label="解析" rows={3} value={item.analysis} update={analysis=>patch({analysis})}/>
    <div className={css.notes}>
      <EditableText label="教法备注 · 题前" rows={2} value={item.topNote} update={topNote=>patch({topNote})}/>
      <EditableText label="教法备注 · 题后" rows={2} value={item.note} update={note=>patch({note})}/>
    </div>
    {help&&<p role="status">{help}</p>}
    <div className={css.row}>
      <button className={css.primary} onClick={()=>apply(false)}><Check size={15}/>{adapt?"替换原题":"应用到本卷"}</button>
      {adapt&&<button onClick={()=>apply(true)}><CopyPlus size={15}/>插入到原题下方</button>}
      <small>仅变更当前试卷，题库原题保留。</small>
    </div>
  </div>
}

export function ItemMenu({index,total,act}:{index:number;total:number;act:(key:string)=>void}){
  return <div className="block-bubble-menu" onClick={e=>e.stopPropagation()}>
    {["编辑","改编","相似题","替换","题源与作答"].map(label=><button className="float-button" key={label} onClick={()=>act(label)}>{label}</button>)}
    {([["复制",Copy],["插入题目",FilePlus2],["上移",ArrowUp],["下移",ArrowDown],["移除",Trash2]] as const).map(([label,Icon])=>
      <button className="float-button" title={label} aria-label={label+"第"+(index+1)+"题"} key={label}
        disabled={(label==="上移"&&!index)||(label==="下移"&&index+1===total)} onClick={()=>act(label)}><Icon size={15}/></button>)}
  </div>
}
