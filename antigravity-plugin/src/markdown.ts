import { Icons } from "./icons.ts";

export function escapeHtml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInline(raw: string): string {
  // Replace inline code spans with placeholders first so **bold `code`** and [`code`](url) work cleanly
  const codeSpans: string[] = [];
  const withPlaceholders = raw.replace(/`([^`\n]+)`/g, (_m, inner: string) => {
    const idx = codeSpans.push(`<code class="md-inline-code">${escapeHtml(inner)}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });

  let s = escapeHtml(withPlaceholders);
  // Markdown links [text](url) — allow only safe http(s) or display plain badge for file://
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    if (/^https?:\/\//i.test(url)) {
      return `<a class="md-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    }
    return `<span class="md-file-ref" title="${url}">${label}</span>`;
  });
  // Bold **text**
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  // Italic *text*
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>");
  // Strikethrough ~~text~~
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");

  return s.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => codeSpans[Number(idxStr)] || "");
}

/**
 * Lightweight, strictly escaped Markdown renderer tailored for developer agent prose,
 * fenced code blocks (with copy button), GFM tables, lists, blockquotes, and headings.
 */
export function renderMarkdown(source: string): string {
  const normalized = String(source || "").replace(/\r\n/g, "\n");
  if (!normalized.trim()) return "";

  const lines = normalized.split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block ```lang
    const fenceMatch = /^(`{3,}|~{3,})\s*([a-zA-Z0-9_+#.-]*)\s*$/.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2] || "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith(fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const codeText = codeLines.join("\n");
      const encoded = encodeURIComponent(codeText);
      out.push(
        `<div class="md-code-block">` +
          `<div class="md-code-head">` +
            `<span class="md-code-lang">${escapeHtml(lang || "code")}</span>` +
            `<button type="button" class="md-copy-btn" data-copy-code="${encoded}" title="复制代码">${Icons.copy(12)}<span>复制</span></button>` +
          `</div>` +
          `<pre><code>${escapeHtml(codeText)}</code></pre>` +
        `</div>`
      );
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      out.push(`<hr class="md-hr" />`);
      i++;
      continue;
    }

    // Heading (h1-h6)
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const clsLevel = Math.min(4, level);
      out.push(`<h${level} class="md-h md-h${clsLevel}">${renderInline(headingMatch[2].trim())}</h${level}>`);
      i++;
      continue;
    }

    // GFM table (header | separator | rows)
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      const splitRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        bodyRows.push(splitRow(lines[i]));
        i++;
      }
      out.push(
        `<div class="md-table-wrap"><table class="md-table"><thead><tr>` +
          headers.map((h) => `<th>${renderInline(h)}</th>`).join("") +
          `</tr></thead><tbody>` +
          bodyRows
            .map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInline(r[idx] || "")}</td>`).join("")}</tr>`)
            .join("") +
          `</tbody></table></div>`
      );
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      out.push(`<blockquote class="md-quote">${renderMarkdown(quoteLines.join("\n"))}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*[-*+]\s+/, "");
        const checkMatch = /^\[( |x|X)\]\s+(.*)$/.exec(content);
        if (checkMatch) {
          const checked = checkMatch[1].toLowerCase() === "x";
          items.push(
            `<li class="md-task-item"><span class="md-task-box ${checked ? "is-done" : ""}">${checked ? Icons.check(10) : ""}</span><span>${renderInline(checkMatch[2])}</span></li>`
          );
        } else {
          items.push(`<li>${renderInline(content)}</li>`);
        }
        i++;
      }
      out.push(`<ul class="md-list">${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol class="md-list md-olist">${items.join("")}</ol>`);
      continue;
    }

    // Paragraph (coalesce contiguous plain text lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(`{3,}|~{3,})/.test(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    out.push(`<p class="md-p">${paraLines.map((l) => renderInline(l)).join("<br/>")}</p>`);
  }

  return out.join("");
}

/**
 * Renders unified git diff text with semantic add/del/hunk highlighting.
 */
export function renderUnifiedDiff(diffText: string): string {
  const lines = String(diffText || "").replace(/\r\n/g, "\n").split("\n");
  if (lines.length === 0 || (lines.length === 1 && !lines[0])) {
    return `<div class="diff-empty">该文件暂无文本差异</div>`;
  }
  const rows = lines.map((line, idx) => {
    let cls = "diff-ctx";
    if (line.startsWith("@@")) cls = "diff-hunk";
    else if (line.startsWith("+++") || line.startsWith("---")) cls = "diff-meta";
    else if (line.startsWith("+")) cls = "diff-add";
    else if (line.startsWith("-")) cls = "diff-del";
    return `<div class="diff-line ${cls}"><span class="diff-ln">${idx + 1}</span><span class="diff-code">${escapeHtml(line)}</span></div>`;
  });
  return `<div class="diff-viewer">${rows.join("")}</div>`;
}
