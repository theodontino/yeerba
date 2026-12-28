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
   "/Applications/LibreOffice.app/Contents/MacOS/soffice","/opt/homebrew/bin/soffice","/usr/bin/soffice"]
   .find((p):p is string=>!!p&&path.isAbsolute(p)&&existsSync(p));
 if(!bin)return;
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),"yb-word-view-"));
 try{
   const original=path.join(dir,"original.docx");
   await fs.writeFile(original,source,{mode:0o600});
   await promisify(execFile)(bin,["-env:UserInstallation="+pathToFileURL(path.join(dir,"profile")).href,"--headless","--norestore","--nodefault","--nolockcheck","--convert-to","pdf","--outdir",dir,original],
    {cwd:dir,timeout:90000,maxBuffer:512000,env:{NODE_ENV:"production",PATH:process.env.PATH,HOME:dir,TMPDIR:dir,LANG:process.env.LANG||"zh_CN.UTF-8"}});
   const pdf=path.join(dir,"original.pdf");
   if((await fs.stat(pdf)).size>128*1024*1024)throw Error("分卷后再试");
   return await fs.readFile(pdf);
 } finally {await fs.rm(dir,{recursive:true,force:true})}
}
