// One pass only. An escaped ampersand must not introduce a second entity.
export function decodeXmlEntities(text:string) {
  const names:Record<string,string> = {lt:"<",gt:">",amp:"&",quot:'"',apos:"'"};
  return text.replace(/&(lt|gt|amp|quot|apos|#x[0-9a-fA-F]+|#\d+);/g,(source,key:string)=>{
    if(key in names)return names[key];
    const value = key.startsWith("#x")?parseInt(key.slice(2),16):Number(key.slice(1));
    return value>0 && value<=0x10ffff && (value<0xd800 || value>0xdfff) ? String.fromCodePoint(value) : source;
  });
}
