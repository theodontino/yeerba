// Native references may have changed since import. Only reuse the stored
// alias of an image matched to this original by its digest.
export type WordSource = {
  lines: string[];
  images: {ref:string; id:string; storedRef?:string}[];
  unsupported: number;
};

export function copyWordLines(source: WordSource, from=1, to=source.lines.length) {
  const aliases=new Map(source.images.map(i=>[i.ref,i.storedRef]));
  return source.lines.slice(from-1,to).map(line=>line.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g,
    (_,label,ref)=>aliases.get(ref) ? "!["+label+"]("+aliases.get(ref)+")" : "[缺图]"));
}
