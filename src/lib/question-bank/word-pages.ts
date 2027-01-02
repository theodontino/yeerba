import { readDocxBuffer } from "./docx-reader";
import { execFile } from "node:child_process";
import { promises as fs, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

// Render a temporary copy, never let Office modify the original. Keep the
// native DOCX as the source and bind preview coordinates to this PDF only.
export async function renderWordPages(source:Buffer){
 const bin=[process.env.YEERBA_OFFICE_BIN,path.join(os.homedir(),"Library/Application Support/Yeerba/Tools/soffice"),
   "/Applications/LibreOffice.app/Contents/MacOS/soffice",path.join(os.homedir(),"Applications/LibreOffice.app/Contents/MacOS/soffice"),
   "/opt/homebrew/bin/soffice","/usr/local/bin/soffice","/usr/bin/soffice"]
   .find((p):p is string=>!!p&&path.isAbsolute(p)&&existsSync(p));
 if(!bin)return;
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),"yb-word-view-"));
 try{
   const original=path.join(dir,"original.docx");
   await fs.writeFile(original,source,{mode:0o600});
   const fontConfig = path.join(dir, "fonts.conf");
   if (process.platform === "darwin") {
     // Scope font discovery and caches to the temporary converter process.
     await fs.writeFile(fontConfig, [
       '<?xml version="1.0"?><fontconfig>',
       '<dir>/System/Library/Fonts</dir><dir>/Library/Fonts</dir>',
       '<cachedir prefix="xdg">fontconfig</cachedir>',
       '</fontconfig>',
     ].join(""), {mode:0o600});
   }
   await promisify(execFile)(bin,["-env:UserInstallation="+pathToFileURL(path.join(dir,"profile")).href,"--headless","--norestore","--nodefault","--nolockcheck","--convert-to","pdf","--outdir",dir,original],
    {cwd:dir,timeout:90000,maxBuffer:512000,env:{NODE_ENV:"production",PATH:process.env.PATH,HOME:dir,TMPDIR:dir,LANG:process.env.LANG||"zh_CN.UTF-8",
      ...(process.platform === "darwin" ? {FONTCONFIG_FILE:fontConfig,XDG_CACHE_HOME:dir}: {})}});
   const pdf=path.join(dir,"original.pdf");
   if((await fs.stat(pdf)).size>128*1024*1024)throw Error("分卷后再试");
   return await fs.readFile(pdf);
 } finally {await fs.rm(dir,{recursive:true,force:true})}
}

// Decode repeated MathType previews once per document. These are reading
// hints for the agent, never approved equations. Missing tools leave a marker.
export async function readWordText(source: Buffer) {
  const refs = new Map<string, number>();
  const previews: string[] = [];
  const doc = readDocxBuffer(source, (id, image) => {
    if (!refs.has(id)) refs.set(id, previews.push(image.toString("base64")) - 1);
    return "\x00" + refs.get(id) + "\x00";
  });
  if (!previews.length) return doc;

  const hints = await new Promise<unknown[]>((resolve) => {
    const child = execFile("python3", ["-I", path.join(process.cwd(),"scripts/bank-formulas.py"), "--read-previews"],
      {timeout: 15000, maxBuffer: 4 * 1024 * 1024}, (error, body) => {
        if (error) return resolve([]);
        try {
          const result = JSON.parse(body);
          resolve(Array.isArray(result) && result.length === previews.length ? result : []);
        } catch { resolve([]); }
      });
    child.stdin?.on("error", () => resolve([]));
    child.stdin?.end(JSON.stringify(previews));
  });
  for (const line of doc.lines) {
    line.text = line.text.replace(/\x00(\d+)\x00/g, (_, index) => {
      const hint = hints[Number(index)];
      return typeof hint === "string" && hint.trim() ? hint : "[FORMULA]";
    });
  }
  return doc;
}
