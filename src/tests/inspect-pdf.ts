import {execFileSync} from "node:child_process";

export function pdfText(input:Buffer) {
  if (input.subarray(0,5).toString()!=="%PDF-") throw Error("PDF expected");
  return execFileSync("pdftotext",["-raw","-","-"],{input,encoding:"utf8"}).replace(/\s/g,"");
}

export function pdfImages(input:Buffer) {
  return execFileSync("pdfimages",["-list","-"],{input,encoding:"utf8"})
    .split("\n").filter(row=>/^\s*\d+\s+\d+\s+image\s/.test(row));
}
