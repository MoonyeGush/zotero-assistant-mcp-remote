/**
 * EPUB text extraction for Cloudflare Workers.
 * Unzips the book, follows the spine order of the OPF package and turns each
 * XHTML document into plain text. Print page markers (epub:type="pagebreak",
 * role="doc-pagebreak", or ids such as "page_23") become "[p. 23]" in the text.
 */

import { unzipSync, strFromU8 } from "fflate";

export interface EpubSection {
  index: number; // 1-based position in the spine
  href: string;
  title: string | null;
  first_page: string | null; // first print page marker in this section
  last_page: string | null; // last print page marker in this section
  text: string;
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", shy: "",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
  return m ? (m[2] ?? m[3] ?? null) : null;
}

function resolvePath(base: string, href: string): string {
  const clean = decodeURIComponent(href.split("#")[0]);
  const parts = (base ? base.split("/") : []).concat(clean.split("/"));
  const out: string[] = [];
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

function pageFromMarker(tag: string): string | null {
  const isBreak =
    /epub:type\s*=\s*["'][^"']*pagebreak/i.test(tag) ||
    /role\s*=\s*["']doc-pagebreak["']/i.test(tag);
  if (isBreak) {
    const v = attr(tag, "title") || attr(tag, "aria-label") || attr(tag, "id") || "";
    const m = v.match(/([0-9]+|[ivxlcdm]+)\s*$/i);
    return m ? m[1] : v || null;
  }
  const id = attr(tag, "id");
  if (id) {
    const m = id.match(/^(?:page|pg|p)[_-]?([0-9]+|[ivxlcdm]+)$/i);
    if (m) return m[1];
  }
  return null;
}

function xhtmlToText(xhtml: string): { text: string; title: string | null; pages: string[] } {
  let body = xhtml;
  const bm = xhtml.match(/<body[^>]*>([\s\S]*)<\/body>/i);
  if (bm) body = bm[1];
  body = body.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "").replace(/\s+/g, " ");

  const hm = body.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i);
  const title = hm ? decodeEntities(hm[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() || null : null;

  const pages: string[] = [];
  body = body.replace(/<[a-z][^>]*>/gi, (tag) => {
    const page = pageFromMarker(tag);
    if (page) {
      pages.push(page);
      return ` [p. ${page}] `;
    }
    if (/^<(p|div|h[1-6]|li|blockquote|tr|section|br)\b/i.test(tag)) return "\n";
    return "";
  });
  body = body.replace(/<\/(p|div|h[1-6]|li|blockquote|tr|section)>/gi, "\n").replace(/<[^>]+>/g, "");
  const text = decodeEntities(body)
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, title, pages };
}

export function epubToSections(bytes: Uint8Array): { title: string | null; sections: EpubSection[] } {
  const files = unzipSync(bytes);
  const get = (p: string) => (files[p] ? strFromU8(files[p]) : null);

  const container = get("META-INF/container.xml");
  const opfPath = container?.match(/full-path\s*=\s*"([^"]+)"/i)?.[1];
  if (!opfPath) throw new Error("Not a valid EPUB (no container.xml / OPF path).");
  const opf = get(opfPath);
  if (!opf) throw new Error(`OPF file not found: ${opfPath}`);
  const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/")) : "";

  const bookTitle =
    decodeEntities(opf.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i)?.[1] ?? "").trim() || null;

  const manifest: Record<string, { href: string; type: string }> = {};
  for (const tag of opf.match(/<item\b[^>]*>/gi) ?? []) {
    const id = attr(tag, "id");
    const href = attr(tag, "href");
    if (id && href) manifest[id] = { href, type: attr(tag, "media-type") || "" };
  }
  const spine = (opf.match(/<itemref\b[^>]*>/gi) ?? [])
    .map((t) => attr(t, "idref"))
    .filter((id): id is string => !!id && !!manifest[id]);

  const sections: EpubSection[] = [];
  spine.forEach((id, i) => {
    const item = manifest[id];
    if (!/html|xml/i.test(item.type)) return;
    const path = resolvePath(opfDir, item.href);
    const raw = get(path);
    if (!raw) return;
    const { text, title, pages } = xhtmlToText(raw);
    if (!text) return;
    sections.push({
      index: i + 1,
      href: item.href,
      title,
      first_page: pages[0] ?? null,
      last_page: pages[pages.length - 1] ?? null,
      text,
    });
  });
  return { title: bookTitle, sections };
}

/** The last print page marker before position `pos` in `text`, if any. */
export function pageAt(text: string, pos: number, fallback: string | null): string | null {
  const before = text.slice(0, pos);
  const all = [...before.matchAll(/\[p\. ([^\]]+)\]/g)];
  return all.length ? all[all.length - 1][1] : fallback;
}
