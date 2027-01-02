"use client";

import { useEffect, useState, type FormEvent } from "react";
import { BookOpen, ChevronLeft, ChevronRight, ExternalLink, Search } from "lucide-react";
import Image from "next/image";
import { requestJson } from "@/lib/api-client";
import { textbookEditions, textbookVolumes } from "@/lib/contracts/teaching-documents";
import type { TextbookResult } from "@/services/textbook-reader";
import css from "./TeachingDocuments.module.css";

const api = "/api/teaching/documents";
type Book = NonNullable<TextbookResult["books"]>[number];
type Place = { documentId: string; pdfPage?: number; printedPage?: number };

function read(view: string, params: Record<string, string> = {}, signal?: AbortSignal) {
  const query = new URLSearchParams({ kind: "textbook", view, ...params });
  return requestJson<TextbookResult>(`${api}?${query}`, { signal });
}

export function TextbookReader({ initialDocument, initialPage }: { initialDocument?: string; initialPage?: number }) {
  const [open, setOpen] = useState(!!initialDocument);
  const [books, setBooks] = useState<Book[]>();
  const [edition, setEdition] = useState("");
  const [volume, setVolume] = useState("");
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [offset, setOffset] = useState(0);
  const [results, setResults] = useState<TextbookResult>();
  const [place, setPlace] = useState<Place | undefined>(initialDocument ? { documentId: initialDocument, pdfPage: initialPage } : undefined);
  const [contents, setContents] = useState<TextbookResult>();
  const [current, setCurrent] = useState<TextbookResult["page"]>();
  const [display, setDisplay] = useState<"image" | "text">("image");
  const [imageFailed, setImageFailed] = useState("");
  const [message, setMessage] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [writing, setWriting] = useState(false);
  const chapter = place?.documentId;
  useEffect(()=>{
    const url=new URL(window.location.href);
    if(chapter && open){
      url.searchParams.set("textbook",chapter);
      if (current && current.documentId===chapter) url.searchParams.set("pdfPage",String(current.pdfPage));
      else if(place?.pdfPage)url.searchParams.set("pdfPage",String(place.pdfPage));
    }else{
      url.searchParams.delete("textbook");url.searchParams.delete("pdfPage");
    }
    if(url.href!==window.location.href)window.history.replaceState(null,"",url);
  },[chapter,current,open,place]);
  const matchedBook = books?.find((item) => item.documentId === chapter);
  const requestedPage = place?.pdfPage ?? (place?.printedPage ? undefined : matchedBook?.firstPage.pdfPage);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    read("catalog", {}, controller.signal).then((value) => { if (!controller.signal.aborted) setBooks(value.books ?? []); }).catch((error) => {
      if (!controller.signal.aborted) setMessage(error.message);
    });
    return () => controller.abort();
  }, [open, refresh]);
  useEffect(() => {
    if (!open || !term) return;
    const controller = new AbortController();
    read("pages", { search: term, edition, volume, offset: String(offset) }, controller.signal)
      .then((value) => { if (!controller.signal.aborted) setResults(value); }).catch((error) => { if (!controller.signal.aborted) setMessage(error.message); });
    return () => controller.abort();
  }, [open, term, edition, volume, offset]);
  useEffect(() => {
    if (!open || !chapter) return;
    const controller = new AbortController();
    read("contents", { documentId: chapter }, controller.signal).then((value) => { if (!controller.signal.aborted) setContents(value); })
      .catch((error) => { if (!controller.signal.aborted) setMessage(error.message); });
    return () => controller.abort();
  }, [open, chapter, refresh]);
  useEffect(() => {
    if (!open || !chapter || (!requestedPage && !place?.printedPage)) return;
    const controller = new AbortController();
    const position = requestedPage ? "pdfPage" : "printedPage";
    read("page", { documentId: chapter, [position]: String(requestedPage ?? place?.printedPage) }, controller.signal).then((value) => { if (!controller.signal.aborted) setCurrent(value.page); })
      .catch((error) => { if (!controller.signal.aborted) setMessage(error.message); });
    return () => controller.abort();
  }, [open, chapter, requestedPage, place?.printedPage, refresh]);

  function openPage(next?: Place) {
    if (next?.documentId === chapter && next?.pdfPage === current?.pdfPage && current) return;
    if (next?.documentId !== chapter || next?.printedPage !== undefined || next?.pdfPage !== current?.pdfPage) setCurrent(undefined);
    setMessage("");
    setImageFailed("");
    if (next?.documentId !== chapter) setContents(undefined);
    setPlace(next);
  }

  function jump(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!chapter) return;
    const value = new FormData(event.currentTarget);
    const page = Number(value.get("number"));
    if (page > 0 && Number.isInteger(page)) {
      const basis = value.get("basis") === "printed" ? "printedPage" : "pdfPage";
      if (page === current?.[basis]) return;
      openPage({ documentId: chapter, [basis]: page });
    }
  }

  async function share(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!matchedBook || !current) return;
    const form = new FormData(event.currentTarget);
    (event.currentTarget.elements.namedItem("secret") as HTMLInputElement).value = "";
    const action = String(form.get("access"));
    setWriting(true);
    setMessage("");
    try {
      const result = await requestJson<{ changed: number }>(api, {
        method: "POST", headers: { "Content-Type": "application/json", "x-st-teacher-confirmation": String(form.get("secret")) },
        body: JSON.stringify({ action: "set_textbook_sharing", documentId: matchedBook.documentId,
          sectionId: action.endsWith("page") ? current.sectionId : undefined, share: action.startsWith("share") }),
      });
      setRefresh((value) => value + 1);
      setMessage(result.changed ? `已更新 ${result.changed} 页的助教共享状态` : "共享状态已符合本次设置");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "无法更新共享状态");
    } finally {
      setWriting(false);
    }
  }

  const selected = current?.documentId === chapter ? current : undefined;
  const bookList = books?.filter((book) => (!edition || edition === book.edition) && (!volume || volume === book.volume));
  const image = selected ? `${api}?pageImage=${encodeURIComponent(selected.documentId)}&pdfPage=${selected.pdfPage}` : "";
  const original = selected ? `${api}?original=${encodeURIComponent(selected.documentId)}#page=${selected.pdfPage}` : "";

  return <details className={css.textbook} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary><BookOpen size={16} aria-hidden="true" /> 高中化学教材</summary>
    {open && <>
      <div className={css.booksToolbar}>
        {chapter && <button onClick={() => { openPage(); setTerm(""); setSearch(""); }}>返回书架</button>}
        <label>版本 <select value={edition} onChange={(event) => { setEdition(event.target.value); setOffset(0); setResults(undefined); }}>
          <option value="">所有版本</option>
          {Object.keys(textbookEditions).map((name) => <option key={name}>{name}</option>)}
        </select></label>
        <label>册次 <select value={volume} onChange={(event) => { setVolume(event.target.value); setOffset(0); setResults(undefined); }}>
          <option value="">所有册次</option>
          {Object.entries(textbookVolumes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <form className={css.booksSearch} onSubmit={(event) => {
          event.preventDefault();
          const next = search.trim();
          if (next !== term || offset) setResults(undefined);
          setTerm(next); setOffset(0);
        }}>
          <input type="search" aria-label="搜索教材" placeholder="搜索章节或正文" value={search} maxLength={200} onChange={(event) => setSearch(event.target.value)} />
          <button aria-label="查找教材"><Search size={15} aria-hidden="true" /> 查找</button>
          {term && <button type="button" onClick={() => { setTerm(""); setSearch(""); setResults(undefined); }}>清除</button>}
        </form>
      </div>
      {bookList?.length ? <small>{bookList.length} 本 · {bookList.reduce((n,b)=>n+b.visiblePages,0)} 页，其中 {bookList.reduce((n,b)=>n+b.imageOnlyPages,0)} 页仅有原图。公式、电子式和图注请对照原页。</small>:null}
      {message && <p role="status">{message}</p>}
      {!!term && <div className={css.bookMatches}>
        <p>{!results?"正在查教材…":results.expandedTerms
            ? `未找到完整短语「${term}」，按「${results.expandedTerms.join("、")}」查到 ${results.total} 页相关内容`
            : `${results.total ?? 0} 页匹配「${term}」`}</p>
        <div className={css.matchScroll}>
          {results?.sections?.map((result) => <button key={result.sectionId} onClick={() => openPage(result)} aria-pressed={selected?.sectionId === result.sectionId}>
            <strong>{result.documentTitle} · {result.locator}</strong>
            <small>{result.ancestry.map((entry) => entry.title).join(" / ") || result.title}</small>
            {result.excerpt && <span>{result.excerpt}</span>}
          </button>)}
        </div>
        {(!!offset || results?.nextOffset != null) && <div className={css.line}>
          <button disabled={!offset} onClick={() => { setResults(undefined); setOffset(offset - 40); }}>上一组</button>
          <button disabled={results?.nextOffset == null} onClick={() => { setOffset(results!.nextOffset!); setResults(undefined); }}>下一组</button>
        </div>}
      </div>}
      {!chapter && !term && (bookList?.length ? <div className={css.shelf}>
        {Object.entries(textbookEditions).map(([name, role]) => {
          const editionBooks = bookList.filter((book) => book.edition === name);
          if (!editionBooks.length) return null;
          return <section key={name} aria-label={name}>
            <h3>{name} <small>{role}</small></h3>
            {editionBooks.map((book) => <button key={book.documentId} onClick={() => openPage(book.firstPage)}>
              {textbookVolumes[book.volume]}
              <small>{book.pageCount} 页</small>
            </button>)}
          </section>;
        })}
      </div> : <p>{bookList ? "暂无符合筛选条件的教材。" : "正在打开书架…"}</p>)}
      {chapter && <div className={css.readerGrid}>
        <nav className={css.contents} aria-label="教材目录">
          <h3>{matchedBook?.title ?? "教材目录"}</h3>
          {matchedBook && <button onClick={() => openPage(matchedBook.firstPage)} aria-pressed={selected?.pdfPage === 1}>封面</button>}
          {contents?.contents?.map((entry) => <button key={`${entry.sectionId}:${entry.title}`} onClick={() => openPage(entry)}
            aria-pressed={selected?.pdfPage === entry.pdfPage} style={{ paddingInlineStart: entry.depth * 10 }}>
            {entry.title}<small>{entry.locator}</small>
          </button>)}
        </nav>
        <section className={css.pagePanel} aria-label="教材阅读">
          {selected ? <>
            <div className={css.pageHeading}>
              <strong>{selected.locator}</strong>
              <span>{selected.ancestry.map((entry) => entry.title).join(" / ")}</span>
            </div>
            <div className={css.booksToolbar}>
              <button disabled={!selected.previous} onClick={() => openPage(selected.previous ?? undefined)}><ChevronLeft size={15} aria-hidden="true" /> 上一页</button>
              <button disabled={!selected.next} onClick={() => openPage(selected.next ?? undefined)}>下一页 <ChevronRight size={15} aria-hidden="true" /></button>
              <form className={css.booksSearch} onSubmit={jump}>
                <select name="basis" aria-label="跳页方式"><option value="pdf">PDF 页</option><option value="printed">印刷页</option></select>
                <input type="number" min={1} name="number" required aria-label="要跳转的页码" />
                <button>跳转</button>
              </form>
              <a href={original} target="_blank" rel="noreferrer">打开原 PDF <ExternalLink size={13} aria-hidden="true" /></a>
            </div>
            <div className={css.booksToolbar} aria-label="页面显示方式">
              <button aria-pressed={display === "image"} onClick={() => setDisplay("image")}>原页</button>
              <button aria-pressed={display === "text"} onClick={() => setDisplay("text")}>提取文本</button>
              <small>{selected.share ? "已与助教共享本页" : "本页私密"}</small>
            </div>
            {display === "image" ? imageFailed === image
              ? <p>暂时无法预览此页。<a href={original} target="_blank" rel="noreferrer">打开原 PDF</a></p>
              : <Image unoptimized src={image} width={1400} height={1980} className={css.pageImage} alt={`${selected.documentTitle}，${selected.locator}原页`} onError={() => setImageFailed(image)} />
              : <pre className={css.pageText}>{selected.body || "该页无可提取文字，请查看原页。"}</pre>}
            <details className={css.bookSharing}>
              <summary>助教共享设置 {matchedBook && <small>{matchedBook.sharedPages}/{matchedBook.pageCount} 页已共享</small>}</summary>
              <form className={css.line} onSubmit={share}>
                <select aria-label="共享范围" name="access" key={selected.sectionId} defaultValue={selected.share ? "private-page" : "share-page"}>
                  <option value="share-page">共享当前页</option><option value="private-page">撤回当前页</option>
                  <option value="share-book">共享本册全部页</option><option value="private-book">撤回本册全部页</option>
                </select>
                <input required name="secret" type="password" aria-label="教师确认口令" placeholder="教师确认口令" autoComplete="off" />
                <button disabled={writing}>更新共享</button>
              </form>
            </details>
          </> : <p>{message || "正在打开教材页…"}</p>}
        </section>
      </div>}
    </>}
  </details>;
}
