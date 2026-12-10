import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate, setTimeout, clearTimeout } from "node:timers";
import { build } from "esbuild";
import {
  mkdtemp,
  readFile,
  writeFile,
  mkdir,
  copyFile,
  rename,
  access,
  readdir,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { Buffer } from "node:buffer";
import { URL } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync } from "fflate";
import { DOMParser } from "@xmldom/xmldom";
import { pdfFixture } from "./pdfFixture.mjs";

const bundle = await build({
  stdin: {
    contents: `export { ArxivTranslationFactory } from './src/modules/arxivTranslation';
      export { DesktopTranslation } from './src/modules/desktopTranslation';
      export { prepareDesktopSource } from './src/modules/desktopRuntime';
      export { LightweightTranslation } from './src/modules/lightweightTranslation';
      export { PdfTranslation } from './src/modules/pdfTranslation';
      export { ensurePortableTex } from './src/modules/latex/portableTex';
      export { translationTaskSnapshot } from './src/modules/translationTasks';
      export { openTranslationReaders } from './src/modules/translationReader';
      export { readSourceArchive } from './src/utils/sourceArchive';
      export { getPageProgress, getPageScrollTop } from './src/utils/pageProgress';
      export { parseArxivId, parseArxivExtra } from './src/utils/arxivId';
      export { alphaXivPaperUrl, extractAlphaXivArxivId } from './src/utils/alphaXiv';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const {
  ArxivTranslationFactory: Factory,
  DesktopTranslation,
  prepareDesktopSource,
  LightweightTranslation,
  PdfTranslation,
  ensurePortableTex,
  translationTaskSnapshot,
  openTranslationReaders,
  readSourceArchive,
  getPageProgress,
  getPageScrollTop,
  parseArxivId,
  parseArxivExtra,
  alphaXivPaperUrl,
  extractAlphaXivArxivId,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("desktop sources preserve template author definitions without hiding prose or examples", () => {
  const authors = String.raw`Bowen Liu\textsuperscript{1,2,3,\textdaggerdbl}, Jianhan Ma\textsuperscript{3}`;
  const definition = String.raw`\newcommand{\PaperAuthors}{${authors}}`;
  const untouched = String.raw`% \newcommand{\PaperAuthors}{Comment example}
\verb|\newcommand{\PaperAuthors}{Inline example}|
\begin{verbatim}
\newcommand{\PaperAuthors}{Code example}
\end{verbatim}
\newcommand{\PaperSubtitle}{Scaling World Action Models}
\newcommand{\PaperAuthorNote}{Work completed during internships.}
\newcommand{\PaperAuthors}[1]{#1}
\newcommand{\PaperAbstract}{A complete scientific abstract.}`;
  const source = `${definition}\n${untouched}`;
  const prepared = prepareDesktopSource(source);
  assert.equal(
    prepared,
    String.raw`\DeclareRobustCommand{\PaperAuthors}{${authors}}` +
      `\n${untouched}`,
  );
  assert.equal(prepareDesktopSource(prepared), prepared);
  assert.equal(
    prepareDesktopSource(
      String.raw`\newcommand* { \PaperAuthors } {${authors}}`,
    ),
    String.raw`\DeclareRobustCommand* { \PaperAuthors } {${authors}}`,
  );
  const main = prepareDesktopSource(
    String.raw`\documentclass{article}` +
      `\n${definition}\n` +
      String.raw`\begin{document}A useful finding.\end{document}`,
  );
  assert.ok(main.includes(String.raw`\DeclareRobustCommand{\PaperAuthors}`));
  assert.ok(
    main.includes(String.raw`\PassOptionsToPackage{no-math}{fontspec}`),
  );
  assert.ok(main.includes("A useful finding."));
  assert.equal(
    prepareDesktopSource(
      "\\LoadClass{article}\n\\pdfminorversion=7\n\\setlength{\\pdfpagewidth}{210mm}",
    ),
    "\\LoadClass{article}\n" +
      " ".repeat("\\pdfminorversion=7".length) +
      "\n\\setlength{\\pdfpagewidth}{210mm}",
  );
});

test("page-relative scrolling preserves progress across zoom and unequal page heights", () => {
  const source = [
    { top: 10, height: 1000 },
    { top: 1020, height: 1500 },
    { top: 2530, height: 800 },
  ];
  const target = source.map((page) => ({
    top: page.top * 2,
    height: page.height * 2,
  }));
  for (const progress of [0, 0.5, 0.99, 1, 1.3, 2.4]) {
    const sourceTop = getPageScrollTop(progress, source);
    assert.ok(Math.abs(getPageProgress(sourceTop, source) - progress) < 1e-9);
    assert.equal(getPageScrollTop(progress, target), sourceTop * 2);
  }
  // Moving half a page crosses the boundary between two differently sized pages.
  const start = getPageScrollTop(0.8, source);
  const delta =
    getPageProgress(getPageScrollTop(1.3, source), source) -
    getPageProgress(start, source);
  assert.ok(Math.abs(delta - 0.5) < 1e-9);
  assert.equal(
    getPageScrollTop(1.1 + delta, target),
    getPageScrollTop(1.6, target),
  );
  const differentLayout = [
    { top: 20, height: 1700 },
    { top: 1730, height: 900 },
    { top: 2640, height: 1300 },
  ];
  assert.equal(getPageScrollTop(1.1 + delta, differentLayout), 2276);
  assert.equal(getPageProgress(2276, differentLayout), 1.6);
});

test("arXiv identifiers retain explicit versions and reject unrelated URLs", () => {
  for (const value of [
    "arxiv:2610.34593v1",
    "2610.34593v1",
    "10.48550/arXiv.2610.34593v1",
    "https://arxiv.org/abs/2610.34593v1",
    "https://arxiv.org/pdf/2610.34593v1.pdf?download=1",
    "https://www.alphaxiv.org/abs/2610.34593v1?view=1",
    "https://alphaxiv.org/abs/2610.34593v1",
    "https://alphaxiv.org/abs/2610.34593v1/",
  ]) {
    assert.equal(parseArxivId(value), "2610.34593v1");
  }
  assert.equal(
    parseArxivId("https://arxiv.org.evil.test/abs/2610.34593v1"),
    null,
  );
  assert.equal(parseArxivId("2610.34593v0"), null);
  assert.equal(
    parseArxivId("https://alphaxiv.org.evil.test/abs/2610.34593v1"),
    null,
  );
  assert.equal(
    parseArxivId(
      "https://alphaxiv.org/abs/2611.jepa-latent-maps-content-geometry",
    ),
    null,
  );
  assert.equal(parseArxivId("2610.34593v1/../../file"), null);
  assert.equal(parseArxivId("hep-th/9901001v2"), "hep-th/9901001v2");
  assert.equal(
    parseArxivExtra("Other: value\narXiv ID: 2610.34593v1"),
    "2610.34593v1",
  );
});

const alphaPage = (html) => new DOMParser().parseFromString(html, "text/html");

test("alphaXiv metadata resolves the current paper and ignores body references and scripts", async () => {
  const fixture = await readFile(
    new URL("../fixtures/alphaxiv-paper.html", import.meta.url),
    "utf8",
  );
  assert.equal(extractAlphaXivArxivId(alphaPage(fixture)), "2611.35007v1");
  for (const metadata of [
    '<meta content="arXiv:2611.35007v1" name="citation_arxiv_id" />',
    '<meta name="citation_doi" content="10.48550/arXiv.2611.35007v1" />',
    '<link href="https://alphaxiv.org/abs/2611.35007v1" rel="canonical" />',
    '<meta property="og:url" content="https://www.alphaxiv.org/abs/2611.35007v1" />',
    '<meta name="citation_pdf_url" content="https://arxiv.org/pdf/2611.35007v1.pdf" />',
  ])
    assert.equal(
      extractAlphaXivArxivId(
        alphaPage(`<html><head>${metadata}</head><body></body></html>`),
      ),
      "2611.35007v1",
    );
  for (const metadata of [
    "",
    '<script>const paper = { arxivId: "2611.35007" }</script>',
    '<meta name="description" content="References arXiv:2611.35007" />',
    '<meta name="citation_doi" content="10.5281/zenodo.24356797" />',
    '<link rel="canonical" href="https://alphaxiv.org.evil.test/abs/2611.35007" />',
    '<meta name="citation_pdf_url" content="https://pdfs.assets.alphaxiv.org.evil.test/2611.35007v1.pdf" />',
    '<meta name="citation_arxiv_id" content="2611.35007" /><link rel="canonical" href="https://alphaxiv.org/abs/2501.12948" />',
    '<meta name="citation_arxiv_id" content="2611.35007v1" /><meta name="citation_pdf_url" content="https://pdfs.assets.alphaxiv.org/2611.35007v2.pdf" />',
  ])
    assert.equal(
      extractAlphaXivArxivId(
        alphaPage(
          `<html><head>${metadata}</head><body><a href="https://arxiv.org/abs/2501.12948">Citation</a><meta name="citation_arxiv_id" content="2501.12948" /></body></html>`,
        ),
      ),
      null,
    );
});

test("alphaXiv lookup accepts only paper pages on the exact host", () => {
  assert.equal(
    alphaXivPaperUrl("http://www.alphaxiv.org/abs/2611.paper-slug?view=1#chat"),
    "https://www.alphaxiv.org/abs/2611.paper-slug",
  );
  for (const value of [
    "https://alphaxiv.org.evil.test/abs/2611.paper-slug",
    "https://alphaxiv.org@evil.test/abs/2611.paper-slug",
    "https://user:password@alphaxiv.org/abs/2611.paper-slug",
    "https://alphaxiv.org:8443/abs/2611.paper-slug",
    "https://alphaxiv.org/@user",
    "file:///abs/2611.paper-slug",
  ])
    assert.equal(alphaXivPaperUrl(value), null);
});

test("item URL version takes precedence over an unversioned DOI", () => {
  const values = {
    DOI: "10.48550/arXiv.2610.34593",
    url: "https://arxiv.org/abs/2610.34593v1",
  };
  assert.equal(
    Factory.extractArxivIdFromItem({ getField: (name) => values[name] || "" }),
    "2610.34593v1",
  );
});

test("await attachment existence and distinguish revisions", async () => {
  globalThis.Zotero = {
    Items: {
      get: () => ({
        attachmentFilename: "paper_hjfy_arxiv_2610.34593v1.pdf",
        fileExists: async () => false,
      }),
    },
  };
  const item = { getAttachments: () => [1] };
  assert.equal(
    await Factory.findExistingTranslationAttachment(
      item,
      "paper_hjfy_arxiv_2610.34593v1.pdf",
    ),
    null,
  );
  globalThis.Zotero.Items.get = () => ({
    attachmentFilename: "paper_hjfy_arxiv_2610.34593v1.pdf",
    fileExists: async () => true,
    getFilePathAsync: async () => "translated.pdf",
  });
  globalThis.IOUtils = { read: async () => Buffer.from(pdfFixture()) };
  assert.ok(
    await Factory.findExistingTranslationAttachment(
      item,
      "paper_hjfy_arxiv_2610.34593v1.pdf",
    ),
  );
  assert.equal(
    await Factory.findExistingTranslationAttachment(
      item,
      "paper_hjfy_arxiv_2610.34593v2.pdf",
    ),
    null,
  );
  globalThis.IOUtils.read = async () => Buffer.from("%PDF-1.5\ntruncated");
  assert.equal(
    await Factory.findExistingTranslationAttachment(
      item,
      "paper_hjfy_arxiv_2610.34593v1.pdf",
    ),
    null,
  );
});

test("desktop adapter handles split UTF-8 JSONL, validates outputs and rejects failures", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hjfy-adapter-test-"));
  const pdf = path.join(directory, "translated.pdf");
  // A header fixture tests adapter validation; no document is generated here.
  await writeFile(pdf, "%PDF-fixture");
  globalThis.PathUtils = {
    ...path,
    profileDir: directory,
    isAbsolute: path.isAbsolute,
    parent: path.dirname,
  };
  globalThis.IOUtils = {
    makeDirectory: (p) => mkdir(p, { recursive: true }),
    writeUTF8: writeFile,
    writeJSON: (p, data) => writeFile(p, JSON.stringify(data)),
    exists: async (p) => {
      try {
        await readFile(p);
        return true;
      } catch {
        return false;
      }
    },
    read: async (p) => new Uint8Array((await readFile(p)).subarray(0, 5)),
  };
  globalThis.Zotero = {
    isWin: true,
    Utilities: { randomString: () => "probe" },
    Prefs: { get: () => "" },
  };
  globalThis.Services = { env: { get: () => directory } };
  let events;
  let exitCode = 0;
  let submitted;
  let terminated = 0;
  const launches = [];
  const originalPrepare = DesktopTranslation.prepareTask;
  const originalPdfPrepare = DesktopTranslation.preparePdfTask;
  DesktopTranslation.preparePdfTask = async (input) => {
    assert.equal(input, path.join(directory, "local source.pdf"));
    return {
      command: path.join(directory, "hjfy-pdf.exe"),
      arguments: [input, "--output", pdf, "--on-page-error", "keep-original"],
      outputPdf: pdf,
      environment: { HJFY_PLUGIN_API_KEY: "secret-fixture" },
      environmentAppend: true,
      stderr: "pipe",
    };
  };
  DesktopTranslation.prepareTask = async (arxivId) => {
    submitted = arxivId;
    return {
      command: path.join(directory, "hjfy-office.exe"),
      arguments: [
        "--latex-project",
        directory,
        "--api-key-env",
        "HJFY_PLUGIN_API_KEY",
      ],
      environment: { HJFY_PLUGIN_API_KEY: "secret-fixture" },
      environmentAppend: true,
      stderr: "pipe",
    };
  };
  globalThis.ChromeUtils = {
    importESModule: () => ({
      Subprocess: {
        pathSearch: async () => {
          throw new Error("Executable PATH search is forbidden");
        },
        call: async (options) => {
          launches.push(options);
          if (options.command.endsWith("taskkill.exe")) {
            terminated++;
            return { wait: async () => ({ exitCode: 0 }) };
          }
          assert.match(options.command, /hjfy-(office|pdf)\.exe$/);
          assert.equal(options.outputPdf, undefined);
          assert.ok(path.isAbsolute(options.command));
          assert.equal(
            options.environment.HJFY_PLUGIN_API_KEY,
            "secret-fixture",
          );
          assert.ok(!options.arguments.join(" ").includes("secret-fixture"));
          const chunks = [
            events.slice(0, 7),
            events.slice(7, 29),
            events.slice(29),
          ];
          let stdinClosed = false;
          return {
            pid: 123,
            stdin: {
              close: async () => {
                stdinClosed = true;
              },
            },
            stdout: { readString: async () => chunks.shift() || "" },
            stderr: { readString: async () => "" },
            wait: async () => {
              assert.equal(
                stdinClosed,
                options.command.endsWith("hjfy-office.exe"),
              );
              return { exitCode };
            },
          };
        },
      },
    }),
  };
  try {
    events = `${JSON.stringify({ type: "progress", message: { text: "正在翻译" } })}\n${JSON.stringify({ type: "run_finished", outcome: "succeeded", output_pdf: pdf })}\n`;
    const messages = [];
    assert.equal(
      await DesktopTranslation.translate("2610.34593v1", (s) =>
        messages.push(s),
      ),
      pdf,
    );
    assert.equal(submitted, "2610.34593v1");
    assert.ok(messages.includes("正在翻译"));
    assert.equal(launches[0].stderr, "pipe");
    assert.equal(terminated, 0);
    assert.equal(launches[0].environment.HJFY_PLUGIN_API_KEY, "");
    events = `${JSON.stringify({ type: "run_finished", outcome: "succeeded", output_pdf: pdf, result: { translation: { fallback_originals: 1 } } })}\n`;
    await assert.rejects(
      DesktopTranslation.translate("2610.34593v1", () => {}),
      /不完整译文/,
    );
    events = `${JSON.stringify({ type: "run_finished", outcome: "failed", output_pdf: pdf })}\n`;
    exitCode = 1;
    await assert.rejects(
      DesktopTranslation.translate("2610.34593v1", () => {}),
      /翻译失败/,
    );
    exitCode = 0;
    events = `${JSON.stringify({ type: "run_finished", outcome: "succeeded" })}\n`;
    await assert.rejects(
      DesktopTranslation.translate("2610.34593v1", () => {}),
      /未生成/,
    );
    const pdfSuccess = events;
    events = `${JSON.stringify({ type: "document_finished", content: { translated: 0 } })}\n${pdfSuccess}`;
    await assert.rejects(
      DesktopTranslation.translatePdf(
        path.join(directory, "local source.pdf"),
        () => {},
      ),
      /未翻译任何内容/,
    );
    events = `${JSON.stringify({ type: "document_finished", content: { translated: 25 } })}\n${pdfSuccess}`;
    assert.equal(
      await DesktopTranslation.translatePdf(
        path.join(directory, "local source.pdf"),
        () => {},
      ),
      pdf,
    );
    assert.ok(launches.at(-1).command.endsWith("hjfy-pdf.exe"));
    events = `${JSON.stringify({ type: "run_finished", outcome: "succeeded", output_pdf: pdf })}\n`;
    await writeFile(pdf, "<html>error</html>");
    await assert.rejects(
      DesktopTranslation.translate("2610.34593v1", () => {}),
      /不是有效的 PDF/,
    );
  } finally {
    DesktopTranslation.prepareTask = originalPrepare;
    DesktopTranslation.preparePdfTask = originalPdfPrepare;
    await rm(directory, { recursive: true, force: true });
  }
});

function tarEntry(name, content = "", type = "0") {
  const data = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12);
  header[156] = type.charCodeAt(0);
  header.write("ustar\0", 257);
  header.fill(32, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return Buffer.concat([
    header,
    data,
    Buffer.alloc((512 - (data.length % 512)) % 512),
  ]);
}

test("JavaScript source extraction supports gzip/tar, PAX and single TeX while rejecting unsafe entries", () => {
  const tex = "\\documentclass{article}\\begin{document}Test\\end{document}";
  const tar = Buffer.concat([
    tarEntry("./project/main.tex", tex),
    tarEntry("project/fig.txt", "figure"),
    Buffer.alloc(1024),
  ]);
  const entries = readSourceArchive(gzipSync(tar));
  assert.deepEqual(
    entries.map((entry) => entry.path),
    ["project/main.tex", "project/fig.txt"],
  );
  assert.equal(Buffer.from(entries[0].data).toString(), tex);
  assert.equal(
    readSourceArchive(gzipSync(Buffer.from(tex)))[0].path,
    "main.tex",
  );
  const record = "23 path=other/main.tex\n";
  assert.equal(Buffer.byteLength(record), 23);
  const pax = Buffer.concat([
    tarEntry("pax", record, "x"),
    tarEntry("main.tex", tex),
  ]);
  assert.equal(readSourceArchive(pax)[0].path, "other/main.tex");
  for (const name of [
    "../main.tex",
    "/main.tex",
    "C:/main.tex",
    "dir\\main.tex",
    "aux.tex",
    "folder./main.tex",
  ]) {
    assert.throws(() => readSourceArchive(tarEntry(name, tex)), /不安全/);
  }
  assert.throws(
    () =>
      readSourceArchive(
        Buffer.concat([tarEntry("main.tex", tex), tarEntry("link", "", "2")]),
      ),
    /链接/,
  );
  assert.throws(
    () =>
      readSourceArchive(
        Buffer.concat([tarEntry("main.tex", tex), tarEntry("MAIN.tex", tex)]),
      ),
    /重复/,
  );
  assert.throws(() => readSourceArchive(tar.subarray(0, 520)), /不完整/);
  assert.throws(
    () => readSourceArchive(Buffer.from("<html>rate limited</html>")),
    /LaTeX/,
  );
});

test("successful attachment import uses the translated file and cleans its staging copy", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "hjfy-attachment-test-"),
  );
  const pdf = path.join(directory, "translated.pdf");
  await writeFile(pdf, pdfFixture());
  let imported;
  let saved = false;
  let parserFailure = false,
    removed = false;
  globalThis.PathUtils = { join: path.join, parent: path.dirname };
  globalThis.IOUtils = { copy: copyFile, remove: rm, read: readFile };
  globalThis.Zotero = {
    PDFWorker: {
      getFullText: async () => {
        if (parserFailure) throw new Error("Invalid page tree");
        return { totalPages: 1, extractedPages: 1 };
      },
    },
    Attachments: {
      importFromFile: async ({ file, parentItemID }) => {
        imported = {
          content: await readFile(file, "utf8"),
          file,
          parentItemID,
        };
        return {
          setField: () => {},
          saveTx: async () => {
            saved = true;
          },
          eraseTx: async () => {
            removed = true;
          },
        };
      },
    },
  };
  try {
    await Factory.savePdfAsAttachment(
      { id: 17, getDisplayTitle: () => "Test paper" },
      pdf,
      "2610.34593v1",
    );
    assert.equal(imported.content, pdfFixture());
    assert.equal(imported.parentItemID, 17);
    assert.ok(imported.file.endsWith("2610.34593v1.pdf"));
    assert.ok(saved);
    await assert.rejects(readFile(imported.file));
    assert.equal(await readFile(pdf, "utf8"), pdfFixture());
    parserFailure = true;
    await assert.rejects(
      Factory.savePdfAsAttachment(
        { id: 17, getDisplayTitle: () => "Test paper" },
        pdf,
        "2610.34593v1",
      ),
      /已撤回本次无效附件/,
    );
    assert.equal(removed, true);
    await assert.rejects(readFile(imported.file));
    assert.equal(await readFile(pdf, "utf8"), pdfFixture());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("batch translation continues after failures without opening progress notifications", async () => {
  const originalTranslate = Factory.translateSingleItem;
  const visited = [];
  const errors = [];
  globalThis.addon = { data: { alive: true } };
  globalThis.ztoolkit = {
    ProgressWindow: class {
      constructor() {
        assert.fail("Translation must not open a progress notification");
      }
    },
    log: (...args) => errors.push(args),
  };
  Factory.translateSingleItem = async (item) => {
    visited.push(item.id);
    if (item.id === 1) throw new Error("Test failure");
  };
  try {
    await Factory.translateSelectedItems([{ id: 1 }, { id: 2 }]);
    await Factory.translateSelectedItems([{ id: 3 }]);
    assert.deepEqual(visited, [1, 2, 3]);
    assert.equal(errors.length, 1);
  } finally {
    Factory.translateSingleItem = originalTranslate;
  }
});

test("translation menu opens readers directly and shows the task list once for a mixed selection", async () => {
  const translated = {
    id: 750,
    attachmentFilename: "Paper_hjfy_arxiv_2610.34593v1.pdf",
    fileExists: async () => true,
    getFilePathAsync: async () => "translated.pdf",
  };
  globalThis.IOUtils = { read: async () => Buffer.from(pdfFixture()) };
  const item = (id, attachments) => ({
    id,
    libraryID: 910,
    isRegularItem: () => true,
    getDisplayTitle: () => "Paper",
    getField: (name) =>
      name === "url" ? "https://arxiv.org/abs/2610.34593v1" : "",
    getAttachments: () => attachments,
    getBestAttachment: async () => translated,
  });
  const existing = item(751, [750]);
  const pending = [item(752, []), item(753, [])];
  let selected = [existing];
  let command;
  let taskLists = 0;
  const read = [];
  const queued = [];
  globalThis.addon = { data: { alive: true, config: { addonRef: "test" } } };
  globalThis.Zotero = {
    Items: { get: () => translated },
    Reader: { open: async (id) => read.push(id) },
  };
  globalThis.ztoolkit = {
    Menu: {
      register: (_menu, entry) => {
        command = entry.commandListener;
      },
    },
    getGlobal: () => ({ getSelectedItems: () => selected }),
    Dialog: class {
      addCell() {
        return this;
      }
      addButton() {
        return this;
      }
      setDialogData() {
        return this;
      }
      open() {
        taskLists++;
        return this;
      }
    },
    log: () => assert.fail("Menu command unexpectedly failed"),
  };
  const original = Factory.translateItem;
  Factory.translateItem = async (selectedItem) => {
    queued.push(selectedItem.id);
  };
  try {
    Factory.registerRightClickMenuItem();
    await command();
    await tick();
    assert.deepEqual(read, [750]);
    assert.equal(taskLists, 0);
    assert.deepEqual(queued, []);

    selected = [...pending, existing];
    await command();
    assert.deepEqual(read, [750, 750]);
    assert.equal(taskLists, 1);
    assert.deepEqual(queued, [752, 753]);
  } finally {
    Factory.translateItem = original;
  }
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("translation queue accepts new batches, limits parallel jobs, deduplicates items and survives failures", async () => {
  const original = Factory.translateItem;
  const gates = new Map([1, 2, 3, 4].map((id) => [id, deferred()]));
  const started = [];
  const errors = [];
  let active = 0,
    maximum = 0;
  const items = [1, 2, 3, 4].map((id) => ({
    id,
    libraryID: 908,
    isRegularItem: () => true,
    getField: () => "",
    getDisplayTitle: () => `Paper ${id}`,
  }));
  globalThis.addon = { data: { alive: true } };
  globalThis.ztoolkit = { log: (...args) => errors.push(args) };
  Factory.translateItem = async (item, report) => {
    started.push(item.id);
    active++;
    maximum = Math.max(maximum, active);
    report(`progress ${item.id}`);
    await gates.get(item.id).promise;
    active--;
    if (item.id === 2) throw new Error("queue fixture failure");
    return item.id;
  };
  const first = Factory.translateSelectedItems(items.slice(0, 3));
  const second = Factory.translateSelectedItems([items[1], items[3]]);
  const duplicate = Factory.translateSingleItem(items[0]);
  try {
    await tick();
    assert.deepEqual(started, [1, 2]);
    const states = translationTaskSnapshot().filter((t) =>
      t.key.startsWith("908:"),
    );
    assert.deepEqual(
      states.map((t) => t.status),
      ["运行中", "运行中", "排队中", "排队中"],
    );
    gates.get(1).resolve();
    await tick();
    assert.deepEqual(started, [1, 2, 3]);
    gates.get(2).resolve();
    await tick();
    assert.deepEqual(started, [1, 2, 3, 4]);
    gates.get(3).resolve();
    gates.get(4).resolve();
    await Promise.all([first, second, duplicate]);
    assert.equal(maximum, 2);
    assert.ok(errors.length >= 1);
    assert.equal(
      translationTaskSnapshot().find((t) => t.key === "908:2").status,
      "失败",
    );
    // Completed tasks can be submitted again (e.g. to open an existing PDF).
    await Factory.translateSingleItem(items[0]);
    assert.equal(started.filter((id) => id === 1).length, 2);
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await Promise.allSettled([first, second, duplicate]);
    Factory.translateItem = original;
  }
});

test("successful imports remove their progress note and diagnostics while failures retain their note", async () => {
  const originalTranslate = LightweightTranslation.translate;
  const originalCleanup = LightweightTranslation.cleanup;
  const originalHasWarnings = LightweightTranslation.hasWarnings;
  const originalSave = Factory.savePdfAsAttachment;
  const events = [],
    notes = [];
  let failing = false,
    warning = false;
  globalThis.addon = { data: { alive: true } };
  globalThis.ChromeUtils = {
    importESModule: () => ({ setTimeout, clearTimeout }),
  };
  globalThis.Zotero = {
    Prefs: { get: () => "lightweight" },
    logError: (error) => {
      throw error;
    },
    Item: class {
      constructor() {
        notes.push(this);
      }
      setNote(html) {
        this.html = html;
      }
      async saveTx() {
        this.id = 99;
        events.push("save-note");
      }
      async eraseTx() {
        events.push("erase-note");
      }
    },
  };
  const item = {
    id: 500,
    libraryID: 909,
    isRegularItem: () => true,
    getDisplayTitle: () => "Lifecycle paper",
    getAttachments: () => [],
    getField: (name) =>
      name === "url" ? "https://arxiv.org/abs/2610.34593v1" : "",
  };
  LightweightTranslation.translate = async (_id, report) => {
    events.push("translate");
    report("正文翻译 1/2");
    if (failing) throw new Error("failure <diagnostic>");
    return "output.pdf";
  };
  LightweightTranslation.cleanup = async () => {
    events.push("cleanup");
  };
  LightweightTranslation.hasWarnings = () => warning;
  Factory.savePdfAsAttachment = async () => {
    events.push("import");
    return { id: 200 };
  };
  try {
    await Factory.translateSingleItem(item);
    assert.ok(events.indexOf("import") < events.indexOf("cleanup"));
    assert.ok(events.indexOf("cleanup") < events.indexOf("erase-note"));
    const saved = events.filter((event) => event === "save-note").length;
    await tick();
    assert.equal(events.filter((event) => event === "save-note").length, saved);
    events.length = 0;
    warning = true;
    await Factory.translateSingleItem(item);
    assert.ok(events.includes("cleanup"));
    assert.ok(!events.includes("erase-note"));
    assert.ok(notes.at(-1).html.includes("完成（有警告）"));
    assert.ok(notes.at(-1).html.includes("编译错误"));
    events.length = 0;
    warning = false;
    failing = true;
    await assert.rejects(Factory.translateSingleItem(item), /failure/);
    assert.ok(!events.includes("cleanup"));
    assert.ok(!events.includes("erase-note"));
    assert.ok(notes.at(-1).html.includes("失败"));
    assert.ok(notes.at(-1).html.includes("&lt;diagnostic&gt;"));
  } finally {
    LightweightTranslation.translate = originalTranslate;
    LightweightTranslation.cleanup = originalCleanup;
    LightweightTranslation.hasWarnings = originalHasWarnings;
    Factory.savePdfAsAttachment = originalSave;
  }
});

test("alphaXiv page metadata reuses both arXiv backends without requiring a PDF attachment", async () => {
  const originalTranslate = LightweightTranslation.translate;
  const originalDesktop = DesktopTranslation.translate;
  const originalCleanup = LightweightTranslation.cleanup;
  const originalDesktopCleanup = DesktopTranslation.cleanup;
  const originalSave = Factory.savePdfAsAttachment;
  const originalIOUtils = globalThis.IOUtils;
  const fixture = await readFile(
    new URL("../fixtures/alphaxiv-paper.html", import.meta.url),
    "utf8",
  );
  let url =
    "https://www.alphaxiv.org/abs/2611.jepa-latent-maps-content-geometry?view=1";
  let backend = "lightweight",
    id = "2611.35007v1",
    lookups = 0,
    imported = 0,
    cleaned = 0,
    available = false;
  const calls = [];
  const opened = [];
  const translated = {
    id: 3,
    attachmentFilename: "Alpha paper_hjfy_arxiv_2611.35007v1.pdf",
    attachmentContentType: "application/pdf",
    getField: () => "幻觉翻译 - Alpha paper",
    fileExists: async () => true,
    getFilePathAsync: async () => "translated.pdf",
  };
  const item = {
    id: 502,
    libraryID: 909,
    isRegularItem: () => true,
    getDisplayTitle: () => "Alpha paper",
    getField: (name) => (name === "url" ? url : ""),
    getBestAttachment: async () => null,
    getAttachments: () => (available ? [translated.id] : []),
  };
  globalThis.addon = { data: { alive: true } };
  globalThis.ChromeUtils = {
    importESModule: () => ({ setTimeout, clearTimeout }),
  };
  globalThis.IOUtils = { read: async () => Buffer.from(pdfFixture()) };
  globalThis.Zotero = {
    Items: { get: () => translated },
    Reader: { open: async (attachmentId) => opened.push(attachmentId) },
    HTTP: {
      request: async (method, pageUrl, options) => {
        lookups++;
        assert.equal(method, "GET");
        assert.equal(
          pageUrl,
          "https://www.alphaxiv.org/abs/2611.jepa-latent-maps-content-geometry",
        );
        assert.equal(options.responseType, "document");
        assert.equal(options.errorDelayMax, 0);
        assert.ok(options.timeout <= 15000);
        return { response: alphaPage(fixture), responseURL: pageUrl };
      },
    },
    Prefs: { get: () => backend },
    Item: class {
      setNote() {}
      async saveTx() {
        this.id = 99;
      }
      async eraseTx() {}
    },
  };
  LightweightTranslation.translate = async (paperId) => {
    assert.equal(paperId, id);
    calls.push("lightweight");
    return "output.pdf";
  };
  DesktopTranslation.translate = async (paperId) => {
    assert.equal(paperId, id);
    calls.push("desktop");
    return "output.pdf";
  };
  LightweightTranslation.cleanup = DesktopTranslation.cleanup = async () => {
    cleaned++;
  };
  Factory.savePdfAsAttachment = async (_item, _output, paperId, kind) => {
    imported++;
    assert.equal(paperId, id);
    assert.equal(kind, "arxiv");
    return { id: 2 };
  };
  try {
    const updates = [];
    await Factory.translateSingleItem(item, (text) => updates.push(text));
    assert.equal(lookups, 1, "Lookup must run once inside the queued task");
    assert.ok(
      updates.some((text) => text.includes("识别到 arXiv：2611.35007v1")),
    );
    backend = "desktop";
    await Factory.translateSingleItem(item);
    assert.equal(lookups, 2);
    url = "https://www.alphaxiv.org/abs/2611.35007v2";
    id = "2611.35007v2";
    await Factory.translateSingleItem(item);
    assert.equal(
      lookups,
      2,
      "Numeric links must preserve the requested version without fetching a page",
    );
    url = "https://www.alphaxiv.org/abs/2611.jepa-latent-maps-content-geometry";
    available = true;
    assert.equal(await Factory.translateSingleItem(item), translated);
    assert.equal(lookups, 3);
    assert.deepEqual(opened, [translated.id]);
    assert.deepEqual(calls, ["lightweight", "desktop", "desktop"]);
    assert.equal(imported, 3);
    assert.equal(cleaned, 3);
  } finally {
    LightweightTranslation.translate = originalTranslate;
    DesktopTranslation.translate = originalDesktop;
    LightweightTranslation.cleanup = originalCleanup;
    DesktopTranslation.cleanup = originalDesktopCleanup;
    Factory.savePdfAsAttachment = originalSave;
    globalThis.IOUtils = originalIOUtils;
  }
});

test("alphaXiv slug routes a local original PDF through the desktop engine", async () => {
  const originalTranslatePdf = DesktopTranslation.translatePdf;
  const originalBabelTranslate = PdfTranslation.translate;
  const originalBabelCleanup = PdfTranslation.cleanup;
  const originalCleanup = DesktopTranslation.cleanup;
  const originalSave = Factory.savePdfAsAttachment;
  const input = path.resolve("paper with spaces.pdf");
  const attachment = {
    key: "SOURCE01",
    id: 1,
    attachmentFilename: "original.pdf",
    attachmentContentType: "application/pdf",
    fileExists: async () => true,
    getFilePathAsync: async () => input,
    getField: () => "Original",
  };
  let source = attachment;
  const fields = {
    url: "https://www.alphaxiv.org/abs/2611.jepa-latent-maps-content-geometry",
    DOI: "10.5281/zenodo.24356797",
    archiveID: "2611.jepa-latent-maps-content-geometry",
  };
  const item = {
    id: 501,
    libraryID: 909,
    isRegularItem: () => true,
    getDisplayTitle: () => "JEPA paper",
    getBestAttachment: async () => source,
    getAttachments: () => (source ? [source.id] : []),
    getField: (name) => fields[name] || "",
  };
  const events = [];
  let pdfBackend = "desktop";
  let lookupMode = "missing",
    lookups = 0;
  globalThis.addon = { data: { alive: true } };
  globalThis.ChromeUtils = {
    importESModule: () => ({ setTimeout, clearTimeout }),
  };
  globalThis.Zotero = {
    HTTP: {
      request: async () => {
        lookups++;
        if (lookupMode === "offline") throw Error("Page unavailable");
        if (lookupMode === "cancel") {
          globalThis.addon.data.alive = false;
          throw Error("Shutdown");
        }
        return {
          response: alphaPage(
            '<html><head></head><body><a href="https://arxiv.org/abs/2501.12948">Cited paper</a></body></html>',
          ),
        };
      },
    },
    Prefs: {
      get: (key) => (key.endsWith(".pdf.backend") ? pdfBackend : "lightweight"),
    },
    Items: { get: () => source },
    logError: (error) => {
      throw error;
    },
    Item: class {
      setNote() {}
      async saveTx() {
        this.id = 99;
      }
      async eraseTx() {}
    },
  };
  DesktopTranslation.translatePdf = async (file) => {
    assert.equal(file, input);
    events.push("desktop-pdf");
    return "output.pdf";
  };
  DesktopTranslation.cleanup = async (output) => {
    assert.equal(output, "output.pdf");
    events.push("cleanup");
  };
  PdfTranslation.translate = async (file) => {
    assert.equal(file, input);
    events.push("babeldoc-pdf");
    return "output.pdf";
  };
  PdfTranslation.cleanup = async () => {
    events.push("babeldoc-cleanup");
  };
  Factory.savePdfAsAttachment = async (_item, output, id, kind) => {
    assert.equal(output, "output.pdf");
    assert.equal(
      Factory.getTranslationAttachmentFilename(item, id, kind),
      "JEPA paper_hjfy_pdf_SOURCE01.pdf",
    );
    events.push("import");
    return { id: 2 };
  };
  try {
    assert.equal(Factory.extractArxivIdFromItem(item), null);
    assert.deepEqual(await Factory.translateSingleItem(item), { id: 2 });
    assert.deepEqual(events, ["desktop-pdf", "import", "cleanup"]);
    assert.equal(lookups, 1);
    pdfBackend = "babeldoc";
    lookupMode = "offline";
    events.length = 0;
    assert.deepEqual(await Factory.translateSingleItem(item), { id: 2 });
    assert.deepEqual(events, ["babeldoc-pdf", "import", "babeldoc-cleanup"]);
    assert.equal(lookups, 2);
    lookupMode = "cancel";
    await assert.rejects(Factory.translateSingleItem(item), /取消/);
    globalThis.addon.data.alive = true;
    lookupMode = "missing";
    source = {
      ...attachment,
      attachmentFilename: "JEPA paper_hjfy_pdf_SOURCE01.pdf",
    };
    await assert.rejects(Factory.translateSingleItem(item), /原文 PDF 附件/);
    fields.url = fields.url.replace("alphaxiv.org", "alphaxiv.org.example.com");
    await assert.rejects(
      Factory.translateSingleItem(item),
      /未找到有效的 arXiv ID/,
    );
    assert.deepEqual(events, ["babeldoc-pdf", "import", "babeldoc-cleanup"]);
  } finally {
    DesktopTranslation.translatePdf = originalTranslatePdf;
    PdfTranslation.translate = originalBabelTranslate;
    PdfTranslation.cleanup = originalBabelCleanup;
    DesktopTranslation.cleanup = originalCleanup;
    Factory.savePdfAsAttachment = originalSave;
  }
});

test("lightweight runtime retries HTTP safely, writes atomic cache and resumes without calling a model again", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hjfy-lite-runtime-"));
  const globals = Object.fromEntries(
    [
      "Zotero",
      "Services",
      "PathUtils",
      "IOUtils",
      "Cc",
      "Ci",
      "ChromeUtils",
    ].map((key) => [key, globalThis[key]]),
  );
  const originalCompiler = LightweightTranslation.runCompiler;
  const compiler = path.join(root, "fixture-tectonic.exe");
  const source = String.raw`\pdfoutput=1
\documentclass{fixture}
\usepackage{fixture-pdf}
\begin{document}
First useful result $x$ and \cite{fixture2026}.

Second useful result $y$.
\bibliographystyle{plain}
\bibliography{missing-references}
\end{document}`;
  const bibliography = String.raw`\begin{thebibliography}{1}
\bibitem{fixture2026} Fixture author. Fixture title. 2026.
\end{thebibliography}`;
  const documentClass = String.raw`\NeedsTeXFormat{LaTeX2e}
\ProvidesClass{fixture}
\LoadClass{article}
\pdfminorversion=7
\setlength{\pdfpagewidth}{210mm}
\setlength{\pdfpageheight}{297mm}`;
  const localPackage = String.raw`\ProvidesPackage{fixture-pdf}
\pdfcompresslevel=9
\pdfobjcompresslevel=2`;
  const legacyPackage = Buffer.from([0x25, 0x20, 0xff, 0x0a]);
  let calls = 0,
    serial = 0,
    status = 429,
    model = "fixture-model",
    compilerOutcome = "stop",
    bibliographyMode = "traditional",
    preflightFailure = true,
    useLocal = false,
    tolerantRuns = 0;
  const temporaryPaths = [],
    delays = [],
    updates = [];
  try {
    await writeFile(compiler, "Fixture only; never executed");
    globalThis.PathUtils = {
      profileDir: root,
      join: path.join,
      parent: path.dirname,
      filename: path.basename,
      isAbsolute: path.isAbsolute,
    };
    globalThis.IOUtils = {
      makeDirectory: (name) => mkdir(name, { recursive: true }),
      exists: async (name) =>
        access(name).then(
          () => true,
          () => false,
        ),
      stat: async (name) => ({ size: (await readFile(name)).length }),
      read: (name) => readFile(name),
      readUTF8: (name) => readFile(name, "utf8"),
      write: (name, data) => writeFile(name, data),
      writeJSON: (name, data) => writeFile(name, JSON.stringify(data)),
      remove: (name) => rm(name, { force: true }),
      writeUTF8: async (name, text, options) => {
        if (!options?.tmpPath) return writeFile(name, text);
        assert.equal(options.flush, true);
        temporaryPaths.push(options.tmpPath);
        await writeFile(options.tmpPath, text);
        await rename(options.tmpPath, name);
      },
    };
    globalThis.Ci = { nsICryptoHash: {} };
    globalThis.Cc = {
      "@mozilla.org/security/hash;1": {
        createInstance: () => {
          const digest = createHash("sha256");
          return {
            SHA256: 1,
            init: () => {},
            update: (bytes) => digest.update(bytes),
            finish: () => digest.digest("latin1"),
          };
        },
      },
    };
    globalThis.Services = {
      logins: { findLogins: () => [{ password: "fixture-secret" }] },
      env: { get: () => "" },
    };
    globalThis.Zotero = {
      Prefs: {
        get: (key) =>
          key.endsWith("tectonicPath")
            ? useLocal
              ? ""
              : compiler
            : key.endsWith("baseUrl")
              ? "http://127.0.0.1/v1"
              : key.endsWith("model")
                ? model
                : "",
      },
      Utilities: { randomString: () => String(++serial) },
      Promise: { delay: async (milliseconds) => delays.push(milliseconds) },
      File: {
        download: async (_url, destination) =>
          writeFile(
            destination,
            Buffer.concat([
              tarEntry("main.tex", source),
              tarEntry("fixture.cls", documentClass),
              tarEntry("fixture-pdf.sty", localPackage),
              tarEntry("legacy.sty", legacyPackage),
              ...(bibliographyMode === "missing"
                ? []
                : [
                    tarEntry(
                      "main.bbl",
                      bibliographyMode === "traditional"
                        ? bibliography
                        : String.raw`\refsection{0}\datalist[entry]{none}\enddatalist`,
                    ),
                  ]),
            ]),
          ),
      },
      HTTP: {
        request: async (_method, _url, options) => {
          calls++;
          options.requestObserver({ status, getResponseHeader: () => "1" });
          if (status !== 200) {
            const failed = status;
            if (status === 429) status = 200;
            throw {
              status: failed,
              message: "fixture-secret",
              responseText: "fixture-secret",
            };
          }
          const segments = JSON.parse(
            JSON.parse(options.body).messages[1].content,
          ).segments;
          const content = JSON.stringify({
            segments: segments.map((s) => ({
              id: s.id,
              text: "译文" + (s.text.match(/\[\[HJFY_\d+\]\]/g) || []).join(""),
            })),
          });
          return {
            responseText: JSON.stringify({
              choices: [{ finish_reason: "stop", message: { content } }],
            }),
          };
        },
      },
    };
    const discovered = [];
    globalThis.ChromeUtils = {
      importESModule: () => ({
        Subprocess: {
          pathSearch: async (name) => {
            discovered.push(name);
            return path.join(root, `${name}.exe`);
          },
        },
      }),
    };
    LightweightTranslation.runCompiler = async (command, args) => {
      if (args.at(-1).endsWith("tex-probe.tex")) return;
      const project = path.dirname(args.at(-1));
      const preparedClass = await readFile(
        path.join(project, "fixture.cls"),
        "utf8",
      );
      assert.ok(preparedClass.includes("\\LoadClass{article}"));
      assert.ok(!preparedClass.includes("\\pdfminorversion"));
      assert.ok(preparedClass.includes("\\setlength{\\pdfpagewidth}{210mm}"));
      assert.ok(preparedClass.includes("\\setlength{\\pdfpageheight}{297mm}"));
      const preparedPackage = await readFile(
        path.join(project, "fixture-pdf.sty"),
        "utf8",
      );
      assert.ok(preparedPackage.includes("\\ProvidesPackage{fixture-pdf}"));
      assert.ok(!preparedPackage.includes("\\pdfcompresslevel"));
      assert.ok(!preparedPackage.includes("\\pdfobjcompresslevel"));
      assert.deepEqual(
        await readFile(path.join(project, "legacy.sty")),
        legacyPackage,
      );
      if (args.includes("xdv") || args.includes("-xdv")) {
        const source = await readFile(args.at(-1), "utf8");
        assert.ok(source.includes("First useful result"));
        assert.ok(source.includes("\\usepackage[UTF8,fontset=fandol]{ctex}"));
        assert.ok(!source.includes("\\pdfoutput=1"));
        if (preflightFailure) throw Error("File `wrapstuff.sty' not found.");
        return;
      }
      if (useLocal) {
        assert.equal(command, path.join(root, "latexmk.exe"));
        assert.ok(args.includes("-norc"));
        assert.ok(args.includes("-no-shell-escape"));
      }
      const main = await readFile(args.at(-1), "utf8");
      assert.ok(!main.includes("\\pdfoutput=1"));
      assert.ok(
        main.indexOf("\\PassOptionsToPackage{no-math}{fontspec}") <
          main.indexOf("\\usepackage[UTF8,fontset=fandol]{ctex}"),
      );
      assert.ok(main.includes("\\RequirePackage{xeCJKfntef}"));
      assert.ok(main.includes("译文$x$"));
      assert.ok(main.includes("\\cite{fixture2026}"));
      if (bibliographyMode === "traditional") {
        assert.ok(main.includes("\\input{\\jobname.bbl}"));
        assert.ok(!main.includes("\\bibliography{"));
        assert.ok(!main.includes("\\bibliographystyle{"));
        assert.equal(
          await readFile(
            path.join(path.dirname(args.at(-1)), "main.bbl"),
            "utf8",
          ),
          bibliography,
        );
      } else {
        assert.ok(!main.includes("\\input{\\jobname.bbl}"));
        assert.ok(main.includes("\\bibliography{missing-references}"));
        assert.ok(main.includes("\\bibliographystyle{plain}"));
      }
      if (compilerOutcome === "unresolved") {
        const outputDirectory = args[args.indexOf("--outdir") + 1];
        await writeFile(
          path.join(outputDirectory, "main.log"),
          "Package natbib Warning: There were undefined citations.",
        );
        await writeFile(path.join(outputDirectory, "main.pdf"), pdfFixture());
        return;
      }
      if (["partial", "truncated"].includes(compilerOutcome)) {
        const outputDirectory = args.includes("--outdir")
          ? args[args.indexOf("--outdir") + 1]
          : args.find((argument) => argument.startsWith("-outdir=")).slice(8);
        if (compilerOutcome === "truncated" && args.includes("-f")) {
          tolerantRuns++;
          assert.ok(!args.includes("-halt-on-error"));
        }
        await writeFile(
          path.join(outputDirectory, "main.log"),
          "./main.tex:12: LaTeX Error: recoverable fixture error.",
        );
        await writeFile(
          path.join(outputDirectory, "main.pdf"),
          compilerOutcome === "truncated" && !args.includes("-f")
            ? "%PDF-1.5\ninterrupted xdvipdfmx"
            : pdfFixture(),
        );
        throw Error("Recoverable fixture compilation error");
      }
      throw Error("Stopped before PDF compilation");
    };
    const run = () =>
      LightweightTranslation.translate("2610.34593v1", (text) =>
        updates.push(text),
      );
    await assert.rejects(run(), /Stopped before PDF compilation/);
    assert.equal(calls, 2, "Preflight failure must still cache useful text");
    preflightFailure = false;
    await assert.rejects(run(), /Stopped before PDF compilation/);
    assert.equal(calls, 2);
    assert.deepEqual(delays, [250, 250, 250, 250]);
    assert.equal(temporaryPaths.length, 2);
    assert.equal(new Set(temporaryPaths).size, 2);
    const cache = path.join(root, "hjfy-lightweight", "translations");
    assert.ok((await readdir(cache)).every((name) => name.endsWith(".txt")));
    preflightFailure = true;
    compilerOutcome = "partial";
    const partial = await run();
    assert.ok(partial.endsWith("main.pdf"));
    assert.equal(calls, 2, "A recovered PDF must reuse cached translations");
    assert.equal(LightweightTranslation.hasWarnings(partial), true);
    const partialJob = path.dirname(path.dirname(partial));
    assert.match(
      await readFile(path.join(partialJob, "compile-warnings.json"), "utf8"),
      /Recoverable fixture compilation error/,
    );
    await LightweightTranslation.cleanup(partial);
    assert.equal(
      await access(partialJob).then(
        () => true,
        () => false,
      ),
      true,
      "Warning diagnostics must survive successful attachment cleanup",
    );
    preflightFailure = false;
    compilerOutcome = "stop";
    await assert.rejects(run(), /Stopped before PDF compilation/);
    assert.equal(calls, 2, "A new task must reuse the atomic cache");
    compilerOutcome = "unresolved";
    const unresolved = await run();
    assert.equal(LightweightTranslation.hasWarnings(unresolved), true);
    await LightweightTranslation.cleanup(unresolved);
    assert.equal(
      calls,
      2,
      "Unresolved references must be checked even when all text is cached",
    );
    compilerOutcome = "stop";
    for (bibliographyMode of ["missing", "biblatex"]) {
      await assert.rejects(run(), /Stopped before PDF compilation/);
      assert.equal(calls, 2);
    }
    model = "fixture-401";
    status = 401;
    await assert.rejects(run(), (error) => {
      assert.match(error.message, /HTTP 401/);
      assert.ok(!error.message.includes("fixture-secret"));
      return true;
    });
    assert.equal(
      calls,
      3,
      "Authentication errors must not be retried or split",
    );
    assert.equal(LightweightTranslation.requests.size, 0);
    assert.ok(!updates.join("\n").includes("fixture-secret"));
    useLocal = true;
    model = "fixture-model";
    status = 200;
    await assert.rejects(run(), /Stopped before PDF compilation/);
    assert.deepEqual(discovered.sort(), [
      "bibtex",
      "kpsewhich",
      "latexmk",
      "xelatex",
    ]);
    assert.equal(calls, 3, "Changing compiler must reuse valid translations");
    compilerOutcome = "truncated";
    const recovered = await run();
    assert.equal(tolerantRuns, 1, "Header-only PDF must not skip recovery");
    assert.equal(await readFile(recovered, "utf8"), pdfFixture());
    assert.equal(calls, 3);
    await LightweightTranslation.cleanup(recovered);
  } finally {
    LightweightTranslation.runCompiler = originalCompiler;
    for (const [key, value] of Object.entries(globals)) globalThis[key] = value;
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent portable TeX preparation shares one initialization and can retry after failure", async () => {
  let reads = 0;
  const gate = deferred();
  globalThis.PathUtils = { profileDir: "fixture", join: path.join };
  globalThis.Zotero = { isWin: true, Prefs: { get: () => "" } };
  globalThis.Services = { appinfo: { XPCOMABI: "x86_64-msvc" } };
  globalThis.IOUtils = {
    exists: async () => true,
    readJSON: async () => {
      reads++;
      await gate.promise;
      return {
        archive:
          "f61ce51f0b0ade1015b7de7ef368541c5424e9756ecbd0d7af97d6d48030845f",
        executable: "fixture-digest",
      };
    },
    computeHexDigest: async () => "fixture-digest",
  };
  const updates = [];
  const a = ensurePortableTex((text) => updates.push(text));
  const b = ensurePortableTex((text) => updates.push(text));
  await tick();
  assert.equal(reads, 1);
  gate.resolve();
  assert.equal(await a, await b);
  assert.ok(updates.some((text) => text.includes("等待")));
  globalThis.IOUtils.readJSON = async () => {
    throw new Error("receipt fixture failure");
  };
  await assert.rejects(
    ensurePortableTex(() => {}),
    /receipt fixture/,
  );
  globalThis.IOUtils.readJSON = async () => ({
    archive: "f61ce51f0b0ade1015b7de7ef368541c5424e9756ecbd0d7af97d6d48030845f",
    executable: "fixture-digest",
  });
  assert.ok(await ensurePortableTex(() => {}));
});

test("portable compilers serialize shared cache access and cancelled queued jobs never launch", async () => {
  globalThis.PathUtils = { filename: path.basename };
  const gate = deferred();
  let launches = 0,
    cancelled = false;
  globalThis.ChromeUtils = {
    importESModule: () => ({
      Subprocess: {
        call: async () => {
          launches++;
          return {
            stdin: { close: async () => {} },
            stdout: { readString: async () => "" },
            stderr: { readString: async () => "" },
            wait: async () => {
              await gate.promise;
              return { exitCode: 0 };
            },
          };
        },
      },
    }),
  };
  const first = LightweightTranslation.runCompiler(
    "tectonic",
    [],
    "job-one",
    "cache",
    () => {},
    () => {},
  );
  const second = LightweightTranslation.runCompiler(
    "tectonic",
    [],
    "job-two",
    "cache",
    () => {},
    () => {
      if (cancelled) throw new Error("cancelled");
    },
  );
  const rejected = assert.rejects(second, /cancelled/);
  await tick();
  assert.equal(launches, 1);
  cancelled = true;
  gate.resolve();
  await first;
  await rejected;
  assert.equal(launches, 1);
});

test("cancelling local compilation stops latexmk and its TeX children", async () => {
  const gate = deferred();
  const launches = [];
  globalThis.PathUtils = { filename: path.basename, join: path.join };
  globalThis.Services = { env: { get: () => "C:/Windows" } };
  globalThis.Zotero = { isWin: true };
  globalThis.ChromeUtils = {
    importESModule: () => ({
      Subprocess: {
        call: async (options) => {
          launches.push(options);
          if (options.command.endsWith("taskkill.exe")) {
            gate.resolve();
            return { wait: async () => ({ exitCode: 0 }) };
          }
          return {
            pid: 1234,
            stdin: { close: async () => {} },
            stdout: { readString: async () => "" },
            stderr: { readString: async () => "" },
            wait: async () => {
              await gate.promise;
              return { exitCode: 1 };
            },
          };
        },
      },
    }),
  };
  const running = LightweightTranslation.runCompiler(
    "C:/TeX/latexmk.exe",
    [],
    "local-job",
    "cache",
    () => {},
    () => {},
  );
  const rejected = assert.rejects(running, /本机 TeX 编译失败/);
  await tick();
  await LightweightTranslation.cancelAll();
  await rejected;
  assert.deepEqual(launches[1].arguments, ["/PID", "1234", "/T", "/F"]);
  assert.equal(LightweightTranslation.processes.size, 0);
  assert.equal(LightweightTranslation.localProcesses.size, 0);
});

test("existing translations open beside the available original and fall back to a single reader", async () => {
  const translation = { id: 5 };
  const attachments = [
    { id: 2, attachmentContentType: "text/html" },
    {
      id: 3,
      attachmentContentType: "application/pdf",
      attachmentFilename: "missing.pdf",
      getField: () => "Original missing",
      fileExists: async () => false,
    },
    {
      id: 4,
      attachmentContentType: "application/pdf",
      attachmentFilename: "other_hjfy_arxiv_2610.34593v2.pdf",
    },
    {
      id: 6,
      attachmentContentType: "application/pdf",
      attachmentFilename: "original.pdf",
      getField: () => "Original",
      fileExists: async () => true,
    },
  ];
  const calls = [];
  const parent = {
    getBestAttachment: async () => translation,
    getAttachments: () => attachments.map((attachment) => attachment.id),
  };
  globalThis.Zotero = {
    Items: {
      get: (id) => attachments.find((attachment) => attachment.id === id),
    },
    Reader: {
      open: async (id, location, options) => {
        calls.push({ id, location, options });
        throw new Error("New tab requested");
      },
    },
  };
  await assert.rejects(
    openTranslationReaders(parent, translation),
    /New tab requested/,
  );
  assert.deepEqual(calls, [
    { id: 6, location: undefined, options: { allowDuplicate: true } },
  ]);
  globalThis.Zotero.Reader.open = async (id, location, options) => {
    calls.push({ id, location, options });
  };
  attachments.pop();
  calls.length = 0;
  assert.match(
    await openTranslationReaders(parent, translation),
    /未找到本地原文/,
  );
  assert.deepEqual(calls, [{ id: 5, location: undefined, options: undefined }]);
});

test("opening an existing translation bypasses a busy queue and never creates or updates a log note", async () => {
  const translated = {
    id: 75,
    attachmentFilename: "Paper_hjfy_arxiv_2610.34593v1.pdf",
    fileExists: async () => true,
    getFilePathAsync: async () => "translated.pdf",
  };
  globalThis.IOUtils = { read: async () => Buffer.from(pdfFixture()) };
  const parent = {
    isRegularItem: () => true,
    getDisplayTitle: () => "Paper",
    getField: (name) =>
      name === "url" ? "https://arxiv.org/abs/2610.34593v1" : "",
    getAttachments: () => [75],
    getBestAttachment: async () => translated,
  };
  let opened = 0;
  globalThis.Zotero = {
    Items: { get: () => translated },
    Item: class {
      constructor() {
        assert.fail("Must not create a log note");
      }
    },
    Reader: {
      open: async (id) => {
        assert.equal(id, 75);
        opened++;
      },
    },
  };
  const gate = deferred();
  const original = Factory.translateItem;
  const blockers = [];
  try {
    Factory.translateItem = () => gate.promise;
    for (const id of [801, 802])
      blockers.push(
        Factory.translateSingleItem({
          id,
          libraryID: 910,
          isRegularItem: () => true,
          getField: () => "",
          getDisplayTitle: () => `Busy ${id}`,
        }),
      );
    await tick();
    Factory.translateItem = original;
    for (let i = 0; i < 2; i++) {
      let result;
      const opening = Factory.translateSingleItem(parent).then((item) => {
        result = item;
      });
      await tick();
      assert.equal(result, translated);
      await opening;
    }
    assert.equal(opened, 2);
  } finally {
    gate.resolve();
    await Promise.allSettled(blockers);
    Factory.translateItem = original;
  }
});
