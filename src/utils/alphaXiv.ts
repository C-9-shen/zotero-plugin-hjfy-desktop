import { parseArxivId } from "./arxivId";

export function alphaXivPaperUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (
      !["http:", "https:"].includes(url.protocol) ||
      !["alphaxiv.org", "www.alphaxiv.org"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.port ||
      !/^\/abs\/[\w.-]+\/?$/.test(url.pathname)
    )
      return null;
    return `https://${url.hostname}${url.pathname}`;
  } catch {
    return null;
  }
}

/** Read only the current paper's head metadata, never citations or scripts. */
export function extractAlphaXivArxivId(document: Document): string | null {
  const head = document.getElementsByTagName("head")[0];
  if (!head) return null;
  const ids: string[] = [];
  const add = (value: string) => {
    const id = parseArxivId(value);
    if (id) ids.push(id);
  };
  for (const meta of Array.from<Element>(head.getElementsByTagName("meta"))) {
    const name = (
      meta.getAttribute("name") ||
      meta.getAttribute("property") ||
      ""
    ).toLowerCase();
    const content = (meta.getAttribute("content") || "").trim();
    if (["citation_arxiv_id", "citation_doi"].includes(name)) add(content);
    if (name === "og:url" && alphaXivPaperUrl(content)) add(content);
    if (name === "citation_pdf_url") {
      // alphaXiv serves the current revision on its own PDF asset host.
      const match =
        /^https:\/\/pdfs\.assets\.alphaxiv\.org\/([^?#]+)\.pdf(?:[?#].*)?$/i.exec(
          content,
        );
      if (match) add(match[1]);
      else if (/^https?:\/\/(?:www\.|export\.)?arxiv\.org\//i.test(content))
        add(content);
    }
  }
  for (const link of Array.from<Element>(head.getElementsByTagName("link"))) {
    if (
      !(link.getAttribute("rel") || "")
        .toLowerCase()
        .split(/\s+/)
        .includes("canonical")
    )
      continue;
    const href = link.getAttribute("href") || "";
    if (alphaXivPaperUrl(href)) add(href);
  }
  // Conflicting identities or explicit revisions are ambiguous. Keep PDF fallback.
  if (new Set(ids.map((id) => id.replace(/v\d+$/, ""))).size !== 1) return null;
  const versions = [...new Set(ids.filter((id) => /v\d+$/.test(id)))];
  return versions.length > 1 ? null : versions[0] || ids[0];
}
