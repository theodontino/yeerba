"use client";

import { useState } from "react";
import { typeset } from "@/lib/question-bank/typeset";
import type { InlineRun } from "@/lib/question-bank/inline-content";
import { imageRefs } from "@/lib/question-bank/paper-images";
import { displayOption, optionText, promptLayout } from "@/lib/question-bank/prompt-layout";
import type { ContentGapCode, SemanticImageRefBlock, SemanticIRResult } from "@/lib/question-bank/semantic-ir";

const gapLabels: Record<ContentGapCode, string> = {
  unresolved_formula: "公式原文尚待核对",
  missing_diagram_asset: "缺图，配图资源尚未补齐",
  unverified_critical_diagram: "关键配图尚未核对",
  unreadable_diagram: "缺图，配图内容无法辨认",
  missing_display_derivative: "缺图，配图的显示版本尚未生成",
  stale_version_check: "题目前置知识检查对应旧版本",
  prerequisite_check_conflict: "题目前置知识检查结果存在冲突",
};

const rasterMimes = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp"]);

// Only the local asset endpoint may supply images. Never interpret text as HTML or a URL.
function imageAssetId(ref: SemanticImageRefBlock): string | null {
  if (ref.missingInfo.includes("missing_diagram_asset")) return null;
  if (ref.displayDerivativeStatus === "missing") return null;
  const mime = ref.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const id =
    ref.displayDerivativeStatus === "ready"
      ? ref.displayDerivativeAssetId
      : rasterMimes.has(mime)
        ? ref.assetId
        : null;
  return id && /^[a-zA-Z0-9_-]+$/.test(id) ? id : null;
}

export const questionAssetUrl = (id: string, materialId?:string) =>
  `/api/question-assets/${encodeURIComponent(id)}/content`+(materialId?"?materialId="+encodeURIComponent(materialId):"");

export function QuestionImage({ image, onLoad }: { image: SemanticImageRefBlock; onLoad?: () => void }) {
  return (
    <QuestionAssetImage
      id={imageAssetId(image)}
      onLoad={onLoad}
      alt={image.semanticDescription || "题目配图"}
      unverified={image.semanticVerificationStatus === "unverified"}
    />
  );
}

type QuestionAssetImageProps = {
  id: string | null;
  onLoad?: () => void;
  alt: string;
  unverified?: boolean;
};

export function QuestionAssetImage(props: QuestionAssetImageProps) {
  // A different asset gets a fresh loading state, including when returning to an earlier asset.
  return <QuestionAssetImageContent key={props.id ?? ""} {...props} />;
}

function QuestionAssetImageContent({
  id,
  onLoad,
  alt,
  unverified = false,
}: QuestionAssetImageProps) {
  const [failed, setFailed] = useState(false);
  if (!id || id === "." || id === ".." || failed) {
    return <p className="rounded border border-amber-300 p-2 text-sm">缺图，配图暂时无法显示，请补充或核对。</p>;
  }
  return (
    <figure className="inline-flex max-w-full flex-col align-middle gap-1">
      {/* The endpoint serves a controlled local asset, including ready display derivatives. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={questionAssetUrl(id)}
        alt={alt}
        className="h-auto max-w-full rounded border border-[var(--color-border)] object-contain"
        loading="lazy"
        onLoad={onLoad}
        onError={() => setFailed(true)}
      />
      {unverified && <figcaption className="text-sm">配图内容尚未核对</figcaption>}
    </figure>
  );
}

type Images = {
  allowed?: string[];
  refs?: string[];
  images?: SemanticImageRefBlock[];
};

function Inline({ runs, bindings }: { runs: InlineRun[]; bindings: Images }) {
  const { allowed = [], refs, images } = bindings;
  return <>{runs.map(({ kind, value }, i) => {
    if (kind === "text") return value;
    if (kind === "sub") return <sub key={i}>{value}</sub>;
    if (kind === "sup") return <sup key={i}>{value}</sup>;
    // This is only the filtered, trust-disabled KaTeX output of inlineContent().
    if (kind === "math") return <span key={i} className="inline-block align-baseline max-w-full"
      dangerouslySetInnerHTML={{ __html: value }} />;
    const image = images?.find(a => a.assetId === value);
    if (image) return <QuestionImage key={i} image={image} />;
    const id = refs
      ? refs.length === allowed.length ? allowed[refs.indexOf(value)] : undefined
      : allowed.includes(value) ? value : undefined;
    return id && /^[a-zA-Z0-9_-]+$/.test(id) && id !== "missing" && id !== "original"
      ? <QuestionAssetImage key={i} id={id} alt="题目配图" />
      : <small key={i} role="note">〔配图待核〕</small>;
  })}</>;
}

export function TextBlock({ text, ...bindings }: { text: string } & Images) {
  return <>{typeset(text).map((block, i) => {
    if (block.kind === "paragraph") return <div key={i} className="whitespace-pre-wrap break-words">
      <Inline runs={block.runs} bindings={bindings} />
    </div>;
    const cells = (row: InlineRun[][], Cell: "th" | "td") => row.map((cell, n) =>
      <Cell key={n} className="border border-[var(--color-border)] px-2 py-1">
        <Inline runs={cell} bindings={bindings} />
      </Cell>);
    return <div key={i} className="overflow-x-auto">
      <table className="border-collapse text-sm">
        <thead><tr>{cells(block.rows[0], "th")}</tr></thead>
        <tbody>{block.rows.slice(1).map((row, k) => <tr key={k}>{cells(row, "td")}</tr>)}</tbody>
      </table>
    </div>;
  })}</>;
}

export function QuestionText({ text }: { text: string; part: "stem" | "shared_stem" | "analysis" }) {
  return <TextBlock text={text} />;
}

export function PromptContent({ stem, options, scan, allowed = [], images }: {
  stem: string; options: string[]; scan?: string;
} & Images) {
  const prompt = scan ? { stem: scan, options: [] } : promptLayout(stem, options);
  const used = new Set(imageRefs([prompt.stem, ...prompt.options.map(o => o.text)].join("\n")));
  return <>
    <TextBlock text={prompt.stem} allowed={allowed} images={images} />
    {prompt.options.length > 0 && <ul data-ir="options" aria-label="题目选项">
      {prompt.options.map((o, i) => <li key={i}><TextBlock text={optionText(o)} allowed={allowed} images={images} /></li>)}
    </ul>}
    {allowed.filter(id => !used.has(id)).map(id => <QuestionAssetImage key={id} id={id} alt="题目配图" />)}
  </>;
}

/** Text, options, table cells and figures use the same placement as the paper. */
export function QuestionContent({ ir, catalog = false, options }: {
  ir: Pick<SemanticIRResult, "blocks" | "contentGaps">; catalog?: boolean; options?: string[];
}) {
  const images = ir.blocks.filter((b): b is SemanticImageRefBlock => b.kind === "image_ref");
  const referenced = new Set(ir.blocks.flatMap(b =>
    b.kind === "image_ref" ? [] : imageRefs(b.kind === "text" ? b.text : b.markdown)));
  return (
    <div className="space-y-3">
      {ir.blocks.map((block, index) => {
        if (block.kind === "image_ref")
          return referenced.has(block.assetId) ? null : <QuestionImage key={index} image={block} />;
        if (block.kind === "text" && block.sourcePart === "options") {
          return <ul key={index} data-ir="options" aria-label="题目选项">
            {(options ?? block.text.split("\n")).map((option, n) =>
              <li key={n}><TextBlock text={optionText(displayOption(option,n))} images={images} /></li>)}
          </ul>;
        }
        return <div key={index} data-ir={catalog ? block.sourcePart : undefined}>
          {catalog && block.sourcePart === "answer" && <span data-ir="answer-label">答案</span>}
          <TextBlock text={block.kind === "table" ? block.markdown : block.text} images={images} />
        </div>;
      })}
      {ir.contentGaps.length > 0 && (
        <ul
          aria-label="题面待核对项"
          className="list-disc space-y-1 rounded border border-amber-300 p-3 pl-7 text-sm"
        >
          {ir.contentGaps.map((gap) => (
            <li key={gap}>{gapLabels[gap]}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
