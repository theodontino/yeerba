"use client";

import { useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import type { ParsedQuestionCandidate as Candidate } from "@/lib/question-bank/paper-parser";
import type { ReviewData } from "./types";
import { questionAssetUrl as asset, TextBlock } from "./QuestionContent";
import { WordSourceText } from "./WordSourceText";
import styles from "./QuestionArea.module.css";

// The source reader has no write or sharing capabilities. Keep the page,
// zoom and answer state local to the selected question.
export function QuestionSourceViewer({ data, question, url, images }: {
  data: Pick<ReviewData, "material"|"pages"|"pageRasterAssetIds"|"answerRasters"|"docx"|"revision"|"review">;
  question: Candidate;
  url: string;
  images: string[];
}) {
  const [zoomed, setZoomed] = useState(false);
  const [answers, setAnswers] = useState(false);
  const [nativeWord, setNativeWord] = useState(false);

  const viewer = useRef<HTMLDivElement>(null);
  const selected = question.questionNo;
  const original = data.material.fileAssetId ? asset(data.material.fileAssetId,data.material.id) : "";
  const linked = data.review?.companion;
  const answerOriginal = linked ? asset(linked.fileAssetId,linked.id) : original;
  const showAnswer = answers && !!(question.answerPages || question.answerLine);
  const word = data.docx && !data.pageRasterAssetIds.length;
  const [first, last] = (showAnswer && question.answerPages) || [question.pageStart, question.pageEnd];
  const source = showAnswer ? "解析" : "原件";
  return <>
    <div className={styles.intakeSourceBar}>
      <strong>
        {question.rawLabel} · {word ? (showAnswer ? "答案与解析" : "Word 题面文字") :
          `${source}第 ${first}${last > first ? "–" + last : ""} 页`}
      </strong>
      <span>
        {data.docx && <button type="button" className={styles.quiet} aria-pressed={nativeWord}
          onClick={()=>{setNativeWord(v=>!v);viewer.current?.scrollTo(0,0)}}>
          {nativeWord ? (word ? "返回保存题面" : "返回原页") : "对照 Word 原段落"}
        </button>}
        {!nativeWord && (question.answerPages || question.answerLine) && (
          <button
            type="button"
            className={styles.button}
            aria-pressed={!!showAnswer}
            onClick={() => {
              setAnswers((v) => !v);
              viewer.current?.scrollTo(0, 0);
            }}
          >
            {showAnswer ? "返回题面" : word ? "看解析文字" : "看解析原页"}
          </button>
        )}
        {!word && !nativeWord && <button type="button" className={styles.quiet} onClick={() => setZoomed((v) => !v)}>
          {zoomed ? "适合宽度" : "原尺寸放大"}
        </button>}
        {original && (
          <a
            href={data.docx ? original : `${showAnswer ? answerOriginal : original}#page=${first}`}
            target="_blank"
            rel="noreferrer"
          >
            {data.docx ? "打开 Word 原件" : "打开原页"} <ExternalLink size={13} />
          </a>
        )}
      </span>
    </div>
    <div className={styles.intakePageViewer} data-zoom={zoomed} aria-label="原页对照" ref={viewer}>
      {nativeWord && data.docx ? <WordSourceText key={data.revision+":"+selected+":"+showAnswer} url={url} revision={data.revision}
        line={showAnswer ? question.answerLine : question.wordLines?.[0]} /> : word ? (
        <div className={styles.intakeWordText}>
          <small>
            {showAnswer && question.answerLine ? "原答案从第 "+question.answerLine+" 段开始。" :
              question.wordLines ? "原文第 "+question.wordLines.join("–")+" 段。" : ""}
            配图和公式请对照 Word 原件。
          </small>
          {showAnswer ? <TextBlock text={[question.answerText, question.analysisText].filter(Boolean).join("\n\n") || "暂无解析文字"} refs={question.diagramRefs} allowed={images}/>
            : <div className={styles.wordPrompt}><TextBlock
                text={[question.sharedStemText,question.stemText,...question.options].filter(Boolean).join("\n\n")}
                refs={question.diagramRefs}
                allowed={images}
              /></div>}
        </div>
      ) : Array.from({ length: last - first + 1 }, (_, i) => first + i).map((page) => {
        const raster = (showAnswer && linked ? data.answerRasters : data.pageRasterAssetIds)[
          page - 1
        ];
        const size = data.pages.find((item) => item.pageNumber === page);
        return (
          <div key={selected + source + page + String(zoomed)} className={styles.intakePage}>
            <span>
              {source}第 {page} 页
            </span>
            {raster ? (
              <div className={styles.intakePageCanvas}>
                {/* Deliberately keep the original raster so overlay coordinates match. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={asset(raster,showAnswer&&linked?linked.id:data.material.id)}
                  onLoad={(e) => {
                    const panel = viewer.current;
                    if (page !== first || !panel) return;
                    const top = showAnswer
                      ? question.answerTop
                      : size && question.regions[0]?.y / size.height;
                    // Some existing page matches used source pixels instead of a fraction.
                    if (top) {
                      const ratio = top > 1 ? top / e.currentTarget.naturalHeight : top;
                      panel.scrollTop = Math.max(0, ratio * e.currentTarget.clientHeight - 20);
                    }
                  }}
                  alt={`${source}第 ${page} 页，供核对题目范围`}
                />
                {!showAnswer &&
                  size &&
                  question.regions
                    .filter((r) => (r.page ?? question.pageStart) === page)
                    .map((r, i) => (
                      <span
                        key={i}
                        className={styles.intakeCropOutline}
                        title="预计保存为题面图的范围"
                        style={{
                          left: `${(r.x / size.width) * 100}%`,
                          top: `${(r.y / size.height) * 100}%`,
                          width: `${(r.w / size.width) * 100}%`,
                          height: `${(r.h / size.height) * 100}%`,
                        }}
                      />
                    ))}
              </div>
            ) : (
              <p>本页图片待补。可通过上方链接查看 PDF 原件。</p>
            )}
          </div>
        );
      })}
    </div>
  </>;
}
