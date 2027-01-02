import {execFileSync} from "node:child_process";

export function pdfText(input:Buffer) {
  if (input.subarray(0,5).toString()!=="%PDF-") throw Error("PDF expected");
  return execFileSync("pdftotext",["-raw","-","-"],{input,encoding:"utf8"}).replace(/\s/g,"");
}

export function pdfImages(input:Buffer) {
  return execFileSync("pdfimages",["-list","-"],{input,encoding:"utf8"})
    .split("\n").filter(row=>/^\s*\d+\s+\d+\s+image\s/.test(row));
}

// A fraction bar is a drawn rule, not a "/" glyph. Check the printed geometry
// as well as the text so "1 over 2x" cannot pass as "(1 over 2) times x".
export function pdfWordBoxes(input: Buffer) {
  const xml = execFileSync("pdftotext",["-bbox","-","-"],{input,encoding:"utf8"});
  return Array.from(xml.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]+)<\/word>/g),
    ([,left,top,right,bottom,text]) => ({
      text:text.normalize("NFKC"), x:(+left + +right)/2, y:(+top + +bottom)/2,
    }));
}
