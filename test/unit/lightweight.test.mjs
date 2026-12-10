import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import process from "node:process";
import { setImmediate } from "node:timers/promises";
import { pdfFixture } from "./pdfFixture.mjs";

const bundle = await build({
  stdin: {
    contents: `export * from './src/modules/latex/source'; export * from './src/modules/latex/pipeline'; export * from './src/modules/latex/api'; export * from './src/modules/latex/request'; export * from './src/modules/latex/tectonicSource'; export * from './src/modules/latex/chineseCompilation'; export * from './src/modules/latex/texCompiler'; export * from './src/utils/pdfValidation';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const {
  planLatex,
  discoverTextMacros,
  applyLatexUnits,
  restoreLatex,
  normalizeLatexMarkers,
  findMainFile,
  resolveTexInput,
  addChineseSupport,
  translateLatexProject,
  modelRequest,
  modelResponse,
  ModelRequestError,
  modelRequestFailure,
  retryModelRequest,
  prepareTectonicSource,
  prepareBundledBibliography,
  assertResolvedReferences,
  prepareChineseCompilation,
  findLocalTex,
  texArguments,
  texFailure,
  assertCompletePdf,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const chinese = (text) =>
  text.replace(/[a-zA-Z][a-zA-Z ,.!?:;'-]*/g, (value) =>
    value.startsWith("HJFY_") ? value : "中文译文",
  );
const translateProse = (text) =>
  text
    .split(/(\[\[HJFY_\d+\]\])/)
    .map((part) => (part.startsWith("[[HJFY_") ? part : chinese(part)))
    .join("");
const mapBatch = (text, transform) => {
  const batch = JSON.parse(text);
  batch.segments = batch.segments.map((segment) => ({
    ...segment,
    text: transform(segment.text, segment.id),
  }));
  return JSON.stringify(batch);
};
const translate = (text) => {
  if (text.startsWith('{"segments":')) return mapBatch(text, translateProse);
  return translateProse(text);
};
const hash = async (text) => createHash("sha256").update(text).digest("hex");

test("PDF validation rejects header-only and interrupted converter output", () => {
  const pdf = pdfFixture();
  assert.doesNotThrow(() => assertCompletePdf(Buffer.from(pdf)));
  for (const broken of [
    "%PDF-1.5\n1 0 obj\nstream\ninterrupted font embedding",
    pdf.slice(0, -10),
    pdf.replace(/startxref\n\d+/, "startxref\n9999999"),
    pdf.replace(/startxref\n\d+/, "startxref\n10"),
    "<html>error</html>",
  ])
    assert.throws(() => assertCompletePdf(Buffer.from(broken)), /不完整|损坏/);
});

test("revision formatting macros expose prose across files and preserve other caches", async () => {
  const main = String.raw`\documentclass{article}
\newcommand{\change}[1]{\textcolor{black}{#1}}
\newcommand{\minorrev}[1]{{\color{darkgray} #1}}
\newcommand{\rev}[1]{{#1}}
\begin{document}
\input{intro}
\end{document}`;
  const intro = String.raw`\IEEEPARstart{R}{ecent} advances improve robot learning.

Ordinary prose remains cached.

We show that data is \minorrev{non-essential} and study \change{action rate} with $x$ and \cite{first}.

\change{\textbf{Scene diversity matters.} We evaluate \minorrev{high-quality} data.}

\rev{These results generalize.}`;
  const macros = discoverTextMacros([main]);
  assert.deepEqual([...macros], ["change", "minorrev", "rev"]);
  const { units } = planLatex(intro, true, macros);
  assert.equal(units.length, 5);
  assert.ok(!units[0].protected.some((text) => /Recent|ecent/.test(text)));
  assert.match(units[2].text, /non-essential|action rate/);
  assert.match(units[3].text, /Scene diversity matters/);
  const unchanged = planLatex(intro, true).units[1];
  assert.deepEqual(units[1], unchanged);
  const cacheKey = "revision-macros";
  const key = await hash(
    JSON.stringify([
      "hjfy-lite-v1",
      cacheKey,
      unchanged.text,
      unchanged.protected,
    ]),
  );
  let requested = 0;
  const result = await translateLatexProject(
    new Map([
      ["main.tex", main],
      ["intro.tex", intro],
    ]),
    {
      cacheKey,
      translate: async (text) => {
        requested += JSON.parse(text).segments.length;
        return translate(text);
      },
    },
    {
      read: async (candidate) =>
        candidate === key ? translateProse(unchanged.text) : undefined,
      write: async () => {},
    },
    hash,
    () => {},
    () => {},
  );
  assert.equal(result.cacheHits, 1);
  assert.equal(requested, 4);
  const output = result.files.get("intro.tex");
  assert.doesNotMatch(
    output,
    /ecent|non-essential|action rate|Scene diversity|high-quality|These results/,
  );
  for (const syntax of [
    "\\change{",
    "\\minorrev{",
    "\\rev{",
    "$x$",
    "\\cite{first}",
  ])
    assert.ok(output.includes(syntax));
  assert.equal(
    applyLatexUnits(
      intro,
      units,
      units.map((unit) => unit.text),
    ),
    intro,
  );
});

test("text formatting discovery excludes examples, code, paths and argument manipulation", () => {
  const source = String.raw`\newcommand{\safe}[1]{\textit{#1}}
\newcommand{\pathmacro}[1]{\input{#1}}
\newcommand{\code}[1]{\texttt{#1}}
\newcommand{\duplicate}[1]{#1 #1}
\newcommand{\prefix}[1]{Note: #1}
\newcommand{\optional}[1][default]{\textbf{#1}}
% \newcommand{\commented}[1]{{#1}}
\begin{verbatim}
\newcommand{\example}[1]{{#1}}
\end{verbatim}
\newcommand{\change}[1]{\write18{#1}}`;
  assert.deepEqual([...discoverTextMacros([source])], ["safe"]);
  const input = String.raw`Text \textcolor[rgb]{0,0,0}{colored prose \textbf{inside}} and \color{red}{visible prose}.`;
  const { units } = planLatex(input, true);
  assert.equal(units.length, 1);
  assert.match(units[0].text, /colored prose|visible prose/);
  const output = applyLatexUnits(
    input,
    units,
    units.map((unit) => translateProse(unit.text)),
  );
  assert.doesNotMatch(output, /colored prose|visible prose/);
  assert.ok(output.includes(String.raw`\textcolor[rgb]{0,0,0}{`));
  assert.ok(output.includes(String.raw`\color{red}`));
});

test("LaTeX scanner preserves formulas, syntax, tables, authors, comments and macro definitions", () => {
  const source = String.raw`% \documentclass{fake}
\documentclass{article}
\title{A scientific paper}
\author{Alice Smith}
\newcommand{\method}{Original Method}
\begin{document}
\section{Introduction}
We study $x_i^2$ and \cite{key} with \method. % Keep this comment

\textbf{Useful result} with \ref{sec:test}.
\def\foo#1{Never translate #1}
\begin{equation}x &= y\end{equation}
\begin{tabular}{ll}Name & Value \\ A & 1\end{tabular}
\caption{A useful figure}
\begin{verbatim}Code remains unchanged.\end{verbatim}
\end{document}`;
  const plan = planLatex(source);
  const output = applyLatexUnits(
    source,
    plan.units,
    plan.units.map((unit) => translate(unit.text)),
  );
  for (const original of [
    String.raw`\author{Alice Smith}`,
    String.raw`\newcommand{\method}{Original Method}`,
    String.raw`\def\foo#1{Never translate #1}`,
    String.raw`$x_i^2$`,
    String.raw`\cite{key}`,
    "% Keep this comment\n",
    String.raw`\begin{equation}x &= y\end{equation}`,
    String.raw`\begin{tabular}{ll}Name & Value \\ A & 1\end{tabular}`,
    "Code remains unchanged.",
  ])
    assert.ok(output.includes(original), original);
  assert.ok(!output.includes("A scientific paper"));
  assert.ok(!output.includes("Introduction"));
  assert.ok(output.includes("中文译文"));
  assert.ok(
    addChineseSupport(output).includes(
      String.raw`\usepackage[UTF8,fontset=fandol]{ctex}`,
    ),
  );
  assert.equal(
    addChineseSupport(addChineseSupport(output)),
    addChineseSupport(output),
  );
});

test("Chinese compilation setup precedes font loading, preserves content and skips examples and fragments", () => {
  const source = String.raw`% \\documentclass{fake}
\begin{filecontents*}{example.tex}
\documentclass{example}
\begin{document}Example\end{document}
\end{filecontents*}
\documentclass{article}
\usepackage{template/swam-layout}
\usepackage{template/swam-highlights}
\begin{document}
\studyhl{yellow}{中文结果 \textbf{中文粗体} $x$ \cite{key}}.
\end{document}`;
  for (const input of [source, source.replaceAll("\n", "\r\n")]) {
    const prepared = prepareChineseCompilation(input);
    const classOffset = input.indexOf("\\documentclass{article}");
    assert.equal(prepared.slice(0, classOffset), input.slice(0, classOffset));
    assert.ok(
      prepared.indexOf("\\PassOptionsToPackage{no-math}{fontspec}") <
        prepared.indexOf("\\documentclass{article}"),
    );
    assert.ok(
      prepared.includes(
        "\\microtypesetup{protrusion=false,expansion=false,tracking=false}",
      ),
    );
    assert.ok(
      prepared.includes(String.raw`\@ifpackageloaded{times}`) &&
        prepared.includes(
          String.raw`\IfFileExists{tuptm.fd}{}{\DeclareFontFamilySubstitution{TU}{ptm}{lmr}}`,
        ),
    );
    assert.ok(
      prepared.indexOf(String.raw`\AddToHook{package/axessibility/before}`) <
        prepared.indexOf(String.raw`\documentclass{article}`),
    );
    assert.ok(
      prepared.includes(String.raw`\AddToHook{package/axessibility/after}`),
    );
    assert.ok(prepared.includes("\\RequirePackage{xeCJKfntef}"));
    assert.ok(
      prepared.includes(
        "\\AddToHook{cmd/enit@style@multiline/after}{\\enit@boxdesctrue}",
      ),
    );
    assert.ok(prepared.includes("\\SOUL@hlcolor"));
    assert.ok(prepared.includes(String.raw`\@ifpackageloaded{wrapstuff}`));
    for (const environment of ["figure", "figure*", "table", "table*"])
      assert.ok(
        prepared.includes(
          `\\AddToHook{env/${environment}/before}{\\wrapstuffclear}`,
        ),
      );
    assert.ok(
      prepared.endsWith(input.slice(input.lastIndexOf("\\begin{document}"))),
    );
    assert.equal(prepareChineseCompilation(prepared), prepared);
  }
  for (const input of [
    "中文正文。",
    String.raw`\documentclass{article}`,
    String.raw`\begin{verbatim}\documentclass{article}\begin{document}\end{verbatim}`,
  ])
    assert.equal(prepareChineseCompilation(input), input);
});

test("Tectonic preparation disables standalone pdfoutput assignments without altering comments, examples or line numbers", () => {
  const source = String.raw`\pdfoutput=1
\documentclass{ieeeconf}
\pdfoutput = 1 % Force pdfTeX mode on arXiv
  \global\pdfoutput 1\relax
\pdfoutput=0
\pdfoutput=12
\pdfoutput=\mode
\newcommand{\example}{\pdfoutput=1}
% \pdfoutput=1
\begin{verbatim}
\pdfoutput=1
\end{verbatim}
\begin{lstlisting}[language=TeX]
\pdfoutput=1
\end{lstlisting}
\begin{filecontents*}{sample.tex}
\pdfoutput=1
\end{filecontents*}
\verb|\pdfoutput=1|
\usepackage{hyperref}
\begin{document}
中文 $x$.
\end{document}`;
  for (const input of [source, source.replaceAll("\n", "\r\n")]) {
    const prepared = prepareTectonicSource(input);
    assert.deepEqual(prepared.lines, [1, 3, 4, 5, 6]);
    const before = input.split("\n"),
      after = prepared.source.split("\n");
    assert.equal(after.length, before.length);
    assert.equal(prepared.source.length, input.length);
    for (let line = 0; line < before.length; line++)
      if (!prepared.lines.includes(line + 1))
        assert.equal(after[line], before[line]);
    assert.ok(after[2].endsWith(before[2].slice(before[2].indexOf("%"))));
    assert.deepEqual(prepareTectonicSource(prepared.source), {
      source: prepared.source,
      lines: [],
    });
  }
  assert.deepEqual(prepareTectonicSource("\\pdfoutput=1"), {
    source: " ".repeat(12),
    lines: [1],
  });
  assert.equal(
    prepareTectonicSource("\\pdfoutput=1text").source,
    "\\pdfoutput=1text",
  );
});

test("XeTeX preparation skips pdfTeX glyph mapping and ligature commands", () => {
  const source = String.raw`\input{glyphtounicode.tex} % keep this comment
\pdfgentounicode=1
\DisableLigatures[f]{family=sf*}
\DisableLigatures{encoding=*,family=*}
\input{another-file}
\begin{verbatim}
\input{glyphtounicode}
\pdfgentounicode=1
\DisableLigatures[f]{family=sf*}
\end{verbatim}`;
  const prepared = prepareTectonicSource(source);
  assert.deepEqual(prepared.lines, [1, 2, 3, 4]);
  assert.equal(prepared.source.length, source.length);
  assert.equal(
    prepared.source
      .split("\n")
      .map((line) => line.trim())
      .join("\n"),
    "% keep this comment\n\n\n\n" + source.split("\n").slice(4).join("\n"),
  );
});

test("XeTeX preparation adapts template PDF settings while preserving XeTeX page dimensions", () => {
  const source = String.raw`\NeedsTeXFormat{LaTeX2e}
\ProvidesClass{style}
\LoadClass{article}
\pdfminorversion=7 % preserve comment
  \global\pdfcompresslevel 9\relax
\pdfobjcompresslevel = 2
\setlength{\pdfpagewidth}{210mm}
\setlength{\pdfpageheight}{297mm} % A4 canvas
\ifdefined\pdfminorversion
\fi
\pdfminorversion=\version
\newcommand{\example}{\pdfminorversion=7}
% \pdfminorversion=7
\verb|\setlength{\pdfpagewidth}{1mm}|
\begin{verbatim}
\pdfminorversion=7
\setlength{\pdfpageheight}{1mm}
\end{verbatim}`;
  for (const input of [source, source.replaceAll("\n", "\r\n")]) {
    const prepared = prepareTectonicSource(input);
    assert.deepEqual(prepared.lines, [4, 5, 6]);
    assert.equal(prepared.source.length, input.length);
    const before = input.split("\n"),
      after = prepared.source.split("\n");
    assert.equal(after.length, before.length);
    for (let line = 0; line < before.length; line++)
      if (!prepared.lines.includes(line + 1))
        assert.equal(after[line], before[line]);
    assert.ok(after[3].endsWith(before[3].slice(before[3].indexOf("%"))));
    assert.deepEqual(prepareTectonicSource(prepared.source), {
      source: prepared.source,
      lines: [],
    });
  }
});

test("XeTeX preparation lets a paper override hyperref's textin command", () => {
  const source = String.raw`\documentclass{article}
\usepackage{hyperref}
\begin{document}
\newcommand{\textin}[1]{\fbox{#1}}
\textin{Task instruction}
% \newcommand{\textin}[1]{comment}
\verb|\newcommand{\textin}[1]{example}|
\begin{verbatim}
\newcommand{\textin}[1]{example}
\end{verbatim}
\end{document}`;
  const prepared = prepareTectonicSource(source);
  assert.deepEqual(prepared.lines, [4]);
  assert.ok(
    prepared.source.includes(
      String.raw`\let\textin\relax\newcommand{\textin}[1]{\fbox{#1}}`,
    ),
  );
  assert.ok(
    prepared.source.includes(String.raw`% \newcommand{\textin}[1]{comment}`),
  );
  assert.ok(
    prepared.source.includes(
      String.raw`\verb|\newcommand{\textin}[1]{example}|`,
    ),
  );
  assert.deepEqual(prepareTectonicSource(prepared.source), {
    source: prepared.source,
    lines: [],
  });
});

test("bundled bibliography survives compilation preparation without changing citation commands or examples", () => {
  const source = String.raw`\documentclass{article}
\begin{document}
Results from \citep[see][p. 3]{first,second} and Eq.~\eqref{eq:one}.
% \bibliography{commented}
\verb|\bibliography{example}|
\begin{verbatim}
\bibliographystyle{example}
\bibliography{example}
\end{verbatim}
\bibliographystyle{IEEEtranN}
\bibliography{% Keep this comment
references}
\end{document}`;
  for (const input of [source, source.replaceAll("\n", "\r\n")]) {
    const prepared = prepareBundledBibliography(input);
    assert.equal(prepared.replacements, 1);
    assert.ok(prepared.source.includes(String.raw`\input{\jobname.bbl}`));
    assert.ok(
      !prepared.source.includes(String.raw`\bibliographystyle{IEEEtranN}`),
    );
    assert.ok(prepared.source.includes("% Keep this comment"));
    assert.equal(prepared.source.split("\n").length, input.split("\n").length);
    assert.ok(
      prepared.source.includes(
        input.slice(0, input.indexOf("\\bibliographystyle{IEEEtranN}")),
      ),
    );
    assert.deepEqual(prepareBundledBibliography(prepared.source), {
      source: prepared.source,
      replacements: 0,
    });
  }
  assert.deepEqual(prepareBundledBibliography("No bibliography here."), {
    source: "No bibliography here.",
    replacements: 0,
  });
});

test("unresolved citation and reference warnings are detected for compilation logs", () => {
  for (const warning of [
    "Package natbib Warning: Citation `author2026' on page 1 undefined on input line 4.",
    "LaTeX Warning: Reference `eq:one' on page 2 undefined on input line 4.",
    "LaTeX Warning: Reference `very-long-key' on page 2\n undefined on input line 4.",
    "LaTeX Warning: There were undefined references.",
    "Package natbib Warning: There were undefined citations.",
  ]) {
    assert.throws(
      () => assertResolvedReferences(warning),
      /未解析的文献引用或交叉引用/,
    );
  }
  assert.throws(
    () =>
      assertResolvedReferences(
        "LaTeX Warning: Reference `eq:one' on page 2\n undefined on input line 4.",
      ),
    /eq:one/,
  );
  for (const log of [
    "",
    "Package subfig Warning: Your document class has a bad definition of \\endfigure.",
    "LaTeX Font Warning: Font shape `TU/ptm/m/n' undefined",
    "Package hyperref Warning: Token not allowed in a PDF string (Unicode).",
  ])
    assert.doesNotThrow(() => assertResolvedReferences(log));
});

test("translation preserves complete citation arguments, labels and cross-reference targets", () => {
  const references = [
    String.raw`\cite{author2026,other2025}`,
    String.raw`\citep[see][p.~3]{author2026}`,
    String.raw`\citet*{author2026}`,
    String.raw`\ref{sec:one}`,
    String.raw`\eqref{eq:one}`,
    String.raw`\autoref{fig:one}`,
    String.raw`\cref{tab:one,fig:one}`,
    String.raw`\hyperref[sec:one]{Section one}`,
    String.raw`\label{sec:one}`,
  ];
  const source =
    String.raw`\documentclass{article}\begin{document}` +
    references.map((command) => `See the result ${command}.`).join("\n\n") +
    String.raw`\end{document}`;
  const { units } = planLatex(source);
  const output = applyLatexUnits(
    source,
    units,
    units.map((unit) => translate(unit.text)),
  );
  for (const reference of references)
    assert.ok(output.includes(reference), reference);
});

test("paragraph extraction keeps nested inline formatting and footnotes in context with independent block units", () => {
  const source = String.raw`\documentclass{article}
\title{A test title}
\author{Alice Smith}
\newcommand{\custom}[1]{#1}
\begin{document}
\section{Introduction}
First sentence with \textbf{important \emph{nested words}} and $x_i$.
Still the same paragraph with \cite{ref}.

Second paragraph has \emph{emphasized words} and \custom{Custom prose here}.
A footnote\footnote[2]{Detailed \textit{footnote prose}.} ends here.
\begin{itemize}
\item First list item.
\item Second list item.
\end{itemize}
\begin{tabular}{ll}Column name & Column value \\ Entry & Test\end{tabular}
\caption{A figure caption with $z$.}
\end{document}`;
  const { units } = planLatex(source);
  assert.equal(units.length, 7);
  const fragments = units.map((unit) => restoreLatex(unit, unit.text).trim());
  assert.deepEqual(fragments, [
    "A test title",
    "Introduction",
    String.raw`First sentence with \textbf{important \emph{nested words}} and $x_i$.
Still the same paragraph with \cite{ref}.`,
    String.raw`Second paragraph has \emph{emphasized words} and \custom{Custom prose here}.
A footnote\footnote[2]{Detailed \textit{footnote prose}.} ends here.`,
    "First list item.",
    "Second list item.",
    "A figure caption with $z$.",
  ]);
  assert.equal(
    applyLatexUnits(
      source,
      units,
      units.map((unit) => unit.text),
    ),
    source,
  );
  for (let i = 1; i < units.length; i++)
    assert.ok(units[i - 1].end <= units[i].start);
  const output = applyLatexUnits(
    source,
    units,
    units.map((u) => translate(u.text)),
  );
  for (const original of [
    String.raw`\author{Alice Smith}`,
    String.raw`\newcommand{\custom}[1]{#1}`,
    String.raw`\custom{`,
    String.raw`\begin{tabular}{ll}Column name & Column value \\ Entry & Test\end{tabular}`,
    String.raw`\footnote[2]{`,
    String.raw`\textbf{`,
    String.raw`\emph{`,
    String.raw`\textit{`,
    String.raw`$x_i$`,
    String.raw`\cite{ref}`,
  ])
    assert.ok(output.includes(original), original);
  assert.ok(!output.includes("important"));
  assert.ok(!output.includes("Custom prose here"));
  assert.ok(!output.includes("footnote prose"));
  assert.ok(!output.includes("First list item"));

  const paragraph = units[2];
  assert.ok(paragraph.text.includes("First sentence"));
  assert.ok(paragraph.text.includes("nested words"));
  assert.ok(paragraph.text.includes("Still the same paragraph"));
  assert.throws(
    () => restoreLatex(paragraph, paragraph.text.replace("[[HJFY_0]]", "")),
    /保护标记/,
  );
  assert.throws(
    () =>
      restoreLatex(paragraph, paragraph.text + String.raw`\textit{injected}`),
    /TeX/,
  );
});

test("block boundaries isolate nested lists, display math, environments and included files", () => {
  const source = String.raw`Before the list.
\begin{enumerate}
\item[First] {Outer prose \textbf{with formatting}.}
\begin{itemize}
\item Nested prose.
\end{itemize}
\item Second outer prose.
\end{enumerate}
After the list.\par Following paragraph.
$$x = y$$
Before equation.\begin{equation}z=1\end{equation}After equation.
\[w = 2\]
Before input.\input{section}After input.
\begin{abstract}Abstract prose.\end{abstract}`;
  const { units, inputs } = planLatex(source, true);
  assert.deepEqual(inputs, [{ path: "section", body: true }]);
  assert.deepEqual(
    units.map((u) => restoreLatex(u, u.text).trim()),
    [
      "Before the list.",
      String.raw`{Outer prose \textbf{with formatting}.}`,
      "Nested prose.",
      "Second outer prose.",
      "After the list.",
      "Following paragraph.",
      "Before equation.",
      "After equation.",
      "Before input.",
      "After input.",
      "Abstract prose.",
    ],
  );
  assert.equal(
    applyLatexUnits(
      source,
      units,
      units.map((u) => u.text),
    ),
    source,
  );
});

test("inline recursion preserves paragraph breaks, comments, opaque commands and nested environments", () => {
  const source = String.raw`The result \textbf{has nested \emph{important} prose} continues.
A note\footnote{First note paragraph.

Second note paragraph with \texttt{file\_name} and $x$.
\begin{itemize}\item A note item.\end{itemize}
% Keep comment braces { intact
Final note sentence.} ends the same paragraph.`;
  for (const newline of ["\n", "\r\n"]) {
    const input = source.replace(/\n/g, newline);
    const { units } = planLatex(input, true);
    assert.equal(units.length, 1);
    assert.ok(units[0].text.includes("Final note sentence"));
    assert.ok(units[0].text.includes("ends the same paragraph"));
    assert.equal(restoreLatex(units[0], units[0].text), input);
    const output = restoreLatex(units[0], translate(units[0].text));
    assert.ok(output.includes(String.raw`\texttt{file\_name}`));
    assert.ok(output.includes("% Keep comment braces { intact" + newline));
    assert.ok(output.includes(newline + newline));
  }
});

test("LaTeX validation rejects token corruption and introduced syntax while accepting English output", () => {
  const unit = planLatex("A result $x$ is useful.", true).units[0];
  assert.throws(() => restoreLatex(unit, "结果很有用。"), /保护标记/);
  assert.throws(
    () => restoreLatex(unit, "结果 [[HJFY_0]] \\input{evil}"),
    /TeX/,
  );
  assert.equal(restoreLatex(unit, "结果 [[HJFY_0]][[HJFY_0]]"), "结果 $x$$x$");
  assert.equal(restoreLatex(unit, unit.text), "A result $x$ is useful.");
  assert.throws(() => planLatex("An unclosed $formula", true), /公式未闭合/);
  assert.throws(() => planLatex(String.raw`\input chapter`, true), /花括号/);
  assert.equal(
    restoreLatex(unit, "结果 [[HJFY_0]] 很有用。"),
    "结果 $x$ 很有用。",
  );
});

test("literal prose punctuation is escaped without altering protected syntax or existing escapes", () => {
  const unit = planLatex(
    String.raw`We evaluate all methods with a 50/50 split and $x_i$; see \ref{results}.`,
    true,
  ).units[0];
  const text =
    "成功与失败各占 50%，使用 A&B、#1 和 model_name。[[HJFY_0]]与[[HJFY_1]]。";
  const expected = String.raw`成功与失败各占 50\%，使用 A\&B、\#1 和 model\_name。$x_i$与\ref{results}。`;
  assert.equal(restoreLatex(unit, text), expected);
  assert.equal(
    restoreLatex(
      unit,
      String.raw`成功与失败各占 50\%，使用 A\&B、\#1 和 model\_name。[[HJFY_0]]与[[HJFY_1]]。`,
    ),
    expected,
  );
  for (const syntax of [
    String.raw`\input{evil}`,
    "$x$",
    "{",
    "}",
    "^",
    "~",
    String.raw`\\%`,
    "```",
    "[[HJFY_",
  ])
    assert.throws(() => restoreLatex(unit, text + syntax), /TeX/);
  assert.throws(
    () => restoreLatex(unit, String.raw`结果\\[[HJFY_0]]%[[HJFY_1]]。`),
    /TeX/,
  );
});

test("restoring protected control words keeps their boundary before translated letters and cached output", async () => {
  const source = String.raw`\documentclass{article}
\newcommand{\modelname}{Rollback}
\begin{document}
Experiments show \modelname achieves better results.
\end{document}`;
  const unit = planLatex(source).units[0];
  const cached = "实验表明[[HJFY_0]]实现了更好的结果。";
  assert.equal(
    restoreLatex(unit, cached),
    String.raw`实验表明\modelname 实现了更好的结果。`,
  );
  for (const tail of [" 实现", "。", "2", ""]) {
    assert.equal(
      restoreLatex(unit, `结果[[HJFY_0]]${tail}`),
      String.raw`结果\modelname` + tail,
    );
  }
  assert.equal(
    restoreLatex(unit, "结果[[HJFY_0]]Rollback"),
    String.raw`结果\modelname Rollback`,
  );
  const grouped = planLatex(String.raw`The \modelname{} result.`, true)
    .units[0];
  assert.equal(
    restoreLatex(grouped, "这个[[HJFY_0]]结果。"),
    String.raw`这个\modelname{}结果。`,
  );
  const before = cached;
  let requests = 0;
  const output = await translateLatexProject(
    new Map([["main.tex", source]]),
    {
      cacheKey: "cached-boundary",
      translate: async () => {
        requests++;
        return cached;
      },
    },
    {
      read: async () => cached,
      write: async () => assert.fail("Must reuse cache"),
    },
    hash,
    () => {},
    () => {},
  );
  assert.equal(requests, 0);
  assert.equal(output.cacheHits, 1);
  assert.equal(cached, before);
  assert.ok(output.files.get("main.tex").includes(String.raw`\modelname 实现`));
});

test("control words outside units remain separate from trimmed model and cached prose", async () => {
  for (const command of [String.raw`\item`, String.raw`\par`]) {
    const source = `${command} A useful result.`;
    const units = planLatex(source, true).units;
    assert.equal(units.length, 1);
    assert.equal(applyLatexUnits(source, units, [units[0].text]), source);
    assert.equal(
      applyLatexUnits(source, units, ["我们提出新方法。"]),
      `${command} 我们提出新方法。`,
    );
    assert.equal(
      applyLatexUnits(source, units, ["English result."]),
      `${command} English result.`,
    );
  }
  const source = String.raw`\documentclass{article}\begin{document}
\begin{itemize}
\item A useful result.
\item Another useful result.
\end{itemize}\end{document}`;
  const result = await translateLatexProject(
    new Map([["main.tex", source]]),
    {
      cacheKey: "old-item-cache",
      translate: async () => assert.fail("Must reuse cache"),
    },
    {
      read: async () => "我们提出新方法。",
      write: async () => assert.fail("Must reuse cache"),
    },
    hash,
    () => {},
    () => {},
  );
  assert.equal(result.cacheHits, 2);
  assert.equal(
    (result.files.get("main.tex").match(/\\item 我们/g) || []).length,
    2,
  );
});

test("restoring line-ending control spaces keeps punctuation separate and reuses cached translations", async () => {
  const cached = "我们提出了[[HJFY_0]][[HJFY_1]]（[[HJFY_2]]）。";
  for (const newline of ["\n", "\r\n"]) {
    const body =
      "We propose \\policyfull\\" + newline + "(\\policyname) for control.";
    const unit = planLatex(body, true).units[0];
    assert.deepEqual(unit.protected, ["\\policyfull", "\\", "\\policyname"]);
    assert.equal(
      restoreLatex(unit, cached),
      "我们提出了\\policyfull\\ （\\policyname）。",
    );
    assert.equal(restoreLatex(unit, unit.text), body);
    for (const tail of ["（", "(", "结果", "Name"]) {
      assert.equal(
        restoreLatex({ ...unit, protected: ["\\"] }, `结果[[HJFY_0]]${tail}`),
        `结果\\ ${tail}`,
      );
    }
    assert.equal(
      restoreLatex({ ...unit, protected: ["\\\\"] }, "结果[[HJFY_0]]（"),
      "结果\\\\（",
    );
    const source =
      "\\documentclass{article}\n\\begin{document}\n" +
      body +
      "\n\\end{document}";
    const mainUnit = planLatex(source).units[0];
    const key = await hash(
      JSON.stringify([
        "hjfy-lite-v1",
        "control-space-cache",
        mainUnit.text,
        mainUnit.protected,
      ]),
    );
    const result = await translateLatexProject(
      new Map([["main.tex", source]]),
      {
        cacheKey: "control-space-cache",
        translate: async () => assert.fail("Must reuse existing cache"),
      },
      {
        read: async (requested) => {
          assert.equal(requested, key);
          return cached;
        },
        write: async () => assert.fail("Must preserve cached text"),
      },
      hash,
      () => {},
      () => {},
    );
    assert.equal(result.requests, 0);
    assert.equal(result.cacheHits, 1);
    assert.ok(
      result.files.get("main.tex").includes("\\policyfull\\ （\\policyname）"),
    );
  }
});

test("adjacent protected tokens keep lexical boundaries without changing control symbols", () => {
  const unit = {
    text: "A result [[HJFY_0]][[HJFY_1]].",
    protected: [String.raw`\model`, "Name"],
    start: 0,
    end: 0,
  };
  assert.equal(
    restoreLatex(unit, "结果[[HJFY_0]][[HJFY_1]]。"),
    String.raw`结果\model Name。`,
  );
  const symbol = { ...unit, protected: [String.raw`\\item`, "Name"] };
  assert.equal(
    restoreLatex(symbol, "结果[[HJFY_0]][[HJFY_1]]。"),
    String.raw`结果\\itemName。`,
  );
  const source = String.raw`\中文宏 A result.`;
  const units = [
    {
      start: source.indexOf(" A"),
      end: source.length,
      text: " A result.",
      protected: [],
    },
  ];
  assert.equal(
    applyLatexUnits(source, units, ["译文。"]),
    String.raw`\中文宏译文。`,
  );
});

test("installed TeX is discovered completely and compile arguments preserve isolation", async () => {
  const local = await findLocalTex(async (name) => `C:/TeX/bin/${name}.exe`);
  assert.deepEqual(local, { command: "C:/TeX/bin/latexmk.exe", kind: "local" });
  for (const missing of ["latexmk", "xelatex", "bibtex", "kpsewhich"]) {
    assert.equal(
      await findLocalTex(async (name) => {
        if (name === missing) throw Error("Not installed");
        return `C:/TeX/bin/${name}.exe`;
      }),
      undefined,
    );
  }
  const args = texArguments(local, "C:/paper/main.tex", "C:/out", true);
  for (const option of ["-norc", "-no-shell-escape", "-xdv", "-outdir=C:/out"])
    assert.ok(args.includes(option));
  assert.ok(!args.includes("-pdfxe"));
  assert.ok(texArguments(local, "main.tex", "out").includes("-pdfxe"));
  const tolerant = texArguments(local, "main.tex", "out", false, true);
  assert.ok(tolerant.includes("-f"));
  assert.ok(!tolerant.includes("-halt-on-error"));
  assert.ok(
    texArguments(
      { ...local, bundledBibliography: true },
      "main.tex",
      "out",
    ).includes("-bibtex-"),
  );
  assert.ok(!texArguments(local, "main.tex", "out").includes("-bibtex-"));
  const older =
    "Package wrapstuff Error: Support package expl3 too old.\n" +
    "font summary\n".repeat(400);
  assert.ok(texFailure(older, true).includes("expl3 too old"));
  const portable = { kind: "portable", command: "tectonic.exe" };
  assert.ok(texArguments(portable, "main.tex", "out", true).includes("xdv"));
  assert.ok(texArguments(portable, "main.tex", "out").includes("--untrusted"));
  assert.match(
    texFailure("! LaTeX Error: File `wrapstuff.sty' not found.", false),
    /缺少 TeX 依赖 wrapstuff.sty/,
  );
  assert.match(
    texFailure("! LaTeX Error: File `wrapstuff.sty' not found.", false),
    /便携 TeX 编译失败/,
  );
  assert.match(
    texFailure("! LaTeX Error: File `wrapstuff.sty' not found.", true),
    /本机 TeX 编译失败/,
  );
});

test("numeric TeX layout assignments stay protected and invalidate only affected segment caches", async () => {
  for (const assignment of [
    String.raw`\looseness=-1`,
    String.raw`\tolerance 1000`,
    String.raw`\widowpenalty = 10000`,
  ]) {
    const source = assignment + " A useful result.";
    const unit = planLatex(source, true).units[0];
    assert.deepEqual(unit.protected, [assignment]);
    assert.ok(!unit.text.includes("1000"));
    assert.equal(restoreLatex(unit, "[[HJFY_0]]译文。"), assignment + "译文。");
    const command = /^\\[a-z]+/.exec(assignment)[0];
    const old = {
      text: "[[HJFY_0]]" + source.slice(command.length),
      protected: [command],
    };
    assert.notEqual(
      await hash(
        JSON.stringify(["hjfy-lite-v1", "provider", unit.text, unit.protected]),
      ),
      await hash(
        JSON.stringify(["hjfy-lite-v1", "provider", old.text, old.protected]),
      ),
    );
  }
});

test("filenames and dataset keys stay opaque inside translated paragraphs", () => {
  const source = String.raw`\paragraph{DINO backbones and latent-action quantizers.}
Each variant uses \texttt{laq\_dinov2.pt} or
\texttt{laq\_dinov3.pt} with a separately trained quantizer.

Regression uses \texttt{train\_stride5} and \texttt{val\_stride5}.

Clustering uses \texttt{pos6}; geometry uses \texttt{posgrip8}.`;
  const plan = planLatex(source, true);
  assert.equal(plan.units.length, 4);
  const output = applyLatexUnits(
    source,
    plan.units,
    plan.units.map((unit) => translate(unit.text)),
  );
  for (const literal of [
    String.raw`\texttt{laq\_dinov2.pt}`,
    String.raw`\texttt{laq\_dinov3.pt}`,
    String.raw`\texttt{train\_stride5}`,
    String.raw`\texttt{val\_stride5}`,
    String.raw`\texttt{pos6}`,
    String.raw`\texttt{posgrip8}`,
  ]) {
    assert.ok(output.includes(literal), literal);
    assert.ok(plan.units.some((unit) => unit.protected.includes(literal)));
    assert.ok(
      plan.units.every((unit) => !unit.text.includes(literal.slice(8))),
    );
  }
  assert.equal(planLatex(String.raw`\texttt{pos6}`, true).units.length, 0);
  assert.ok(!output.includes("Each variant uses"));
});

test("names and English prose no longer require Chinese characters", () => {
  for (const text of [
    "Robomimic.",
    "RoboEval.",
    "LIBERO.",
    "DINOv2",
    "Introduction",
    "or",
    "A useful result.",
  ]) {
    const unit = planLatex(text, true).units[0];
    assert.equal(restoreLatex(unit, text), text);
  }
  const unit = planLatex("RoboEval.", true).units[0];
  assert.equal(restoreLatex(unit, "RoboEval"), "RoboEval");
  assert.throws(() => restoreLatex(unit, ""), /空译文/);
});

test("project discovery excludes commented roots and prevents path escape", () => {
  const files = new Map([
    [
      "paper/main.tex",
      String.raw`% \documentclass{fake}
\documentclass{article}`,
    ],
    ["paper/sec/intro.tex", "A useful paragraph."],
    ["other.tex", "% \\documentclass{fake}"],
  ]);
  assert.equal(findMainFile(files), "paper/main.tex");
  assert.equal(
    resolveTexInput("paper/main.tex", "sec/intro", files),
    "paper/sec/intro.tex",
  );
  assert.throws(
    () => resolveTexInput("paper/main.tex", "../../outside", files),
    /超出/,
  );
  assert.throws(
    () => resolveTexInput("paper/main.tex", "C:/secret", files),
    /不支持/,
  );
  assert.throws(
    () =>
      findMainFile(
        new Map([
          ["a.tex", "\\documentclass{article}"],
          ["b.tex", "\\documentclass{article}"],
        ]),
      ),
    /唯一/,
  );
});

test("captionof translates the caption without touching the float type, options or label", () => {
  const source = String.raw`\begin{strip}
\includegraphics{teaser.png}
\captionof{figure}[Short title]{\textbf{Overview.} The result uses $x$ and \cite{key}.}
\label{fig:teaser}
\end{strip}`;
  const { units } = planLatex(source, true);
  assert.equal(units.length, 1);
  assert.match(units[0].text, /Overview\./);
  const output = applyLatexUnits(
    source,
    units,
    units.map(({ text }) => translateProse(text)),
  );
  assert.ok(
    output.includes(
      String.raw`\captionof{figure}[Short title]{\textbf{中文译文}`,
    ),
  );
  assert.ok(output.includes(String.raw`$x$`));
  assert.ok(output.includes(String.raw`\cite{key}`));
  assert.ok(output.includes(String.raw`\label{fig:teaser}`));
  assert.doesNotMatch(output, /The result uses/);
});

test("title hooks discover figure inputs and reuse unaffected paragraph caches", async () => {
  const source = String.raw`\documentclass{article}
\begin{document}
\makeatletter
\g@addto@macro\@maketitle{\input{sec/teaser}}
\makeatother
\maketitle
The main paragraph.
\end{document}`;
  const teaser = String.raw`\begin{minipage}{\textwidth}
\includegraphics{figures/teaser.pdf}
\captionof{figure}{\textbf{Overview.} We scale human data with $x$ fixed.}
\label{fig:teaser}
\end{minipage}`;
  const mainUnit = planLatex(source).units[0];
  const cacheKey = "title-hook";
  const oldKey = await hash(
    JSON.stringify([
      "hjfy-lite-v1",
      cacheKey,
      mainUnit.text,
      mainUnit.protected,
    ]),
  );
  const cache = new Map([[oldKey, translateProse(mainUnit.text)]]);
  const run = () =>
    translateLatexProject(
      new Map([
        ["main.tex", source],
        ["sec/teaser.tex", teaser],
      ]),
      {
        cacheKey,
        translate: async (text) => {
          const segments = JSON.parse(text).segments;
          assert.equal(segments.length, 1);
          assert.match(segments[0].text, /We scale human data/);
          return translate(text);
        },
      },
      {
        read: async (key) => cache.get(key),
        write: async (key, value) => {
          cache.set(key, value);
        },
      },
      hash,
      () => {},
      () => {},
    );
  const result = await run();
  assert.equal(result.cacheHits, 1);
  assert.equal(result.requests, 1);
  assert.ok(
    result.files
      .get("main.tex")
      .includes(String.raw`\g@addto@macro\@maketitle{\input{sec/teaser}}`),
  );
  assert.doesNotMatch(
    result.files.get("sec/teaser.tex"),
    /We scale human data/,
  );
  assert.ok(
    result.files.get("sec/teaser.tex").includes(String.raw`\label{fig:teaser}`),
  );
  assert.equal((await run()).requests, 0);
});

test("twocolumn title content exposes captions and preserves surrounding layout", () => {
  const source = String.raw`\documentclass{article}
\begin{document}
\twocolumn[{%
\renewcommand\twocolumn[1][]{#1}%
\maketitle
\begin{center}
\includegraphics[width=\textwidth]{teaser.pdf}
\caption{\textbf{Paradigm shift.} RGB $\rightarrow$ 3D geometry.}
\label{fig:teaser}
\end{center}%
}]
{\footnotetext{An author note.}}
The main paragraph.
\end{document}`;
  const { units } = planLatex(source);
  assert.equal(units.length, 2);
  const output = applyLatexUnits(
    source,
    units,
    units.map((unit) => translateProse(unit.text)),
  );
  assert.doesNotMatch(output, /Paradigm shift|3D geometry|The main paragraph/);
  assert.ok(output.includes(String.raw`\footnotetext{An author note.}`));
  assert.ok(output.includes(String.raw`\renewcommand\twocolumn[1][]{#1}`));
  assert.ok(
    output.includes(String.raw`\includegraphics[width=\textwidth]{teaser.pdf}`),
  );
  assert.ok(output.includes(String.raw`$\rightarrow$`));
  assert.equal(
    applyLatexUnits(
      source,
      units,
      units.map((unit) => unit.text),
    ),
    source,
  );
});

test("zero-argument figure macros expose captions while other macro contents stay opaque", () => {
  for (const command of [
    "newcommand",
    "renewcommand",
    "providecommand",
    "DeclareRobustCommand",
  ]) {
    for (const count of ["", "[0]"]) {
      const prefix = `\\${command}{\\teaserfigure}${count}{`;
      const source =
        prefix +
        String.raw`%
Layout text stays opaque.
\includegraphics{figures/teaser.pdf}
\captionof{figure}{\textbf{Native actions.} We predict $\hat a$ from video.}
\label{fig:teaser}}
\newcommand{\methodname}{Native LAM}
\newcommand{\dollar}{$}
\newcommand{\examplecaption}{% \caption{Comment stays opaque.}
$}
\newcommand{\custom}[1]{\caption{Keep argument #1 verbatim.}}
\newcommand{\default}[1][Video]{\caption{Keep default #1 verbatim.}}
\begin{verbatim}\newcommand{\example}{\caption{Example stays opaque.}}\end{verbatim}
\teaserfigure`;
      const { units } = planLatex(source, true);
      assert.equal(units.length, 1);
      assert.match(units[0].text, /We predict/);
      const output = applyLatexUnits(
        source,
        units,
        units.map((unit) => translateProse(unit.text)),
      );
      assert.doesNotMatch(output, /Native actions|We predict/);
      assert.ok(output.startsWith(prefix + "%\nLayout text stays opaque."));
      assert.equal(
        output.slice(output.indexOf("\\label")),
        source.slice(source.indexOf("\\label")),
      );
      assert.equal(
        applyLatexUnits(
          source,
          units,
          units.map((unit) => unit.text),
        ),
        source,
      );
    }
  }
});

test("a preamble abstract environment exposes its prose and restores preamble scanning", () => {
  const source = String.raw`\documentclass{nvidiatechreport}
\begin{abstract}
Robot teammates share \textbf{observations} at $t$.

Another abstract paragraph.
\end{abstract}
Preamble text stays untouched.
\author{Author Name}
\begin{document}
The main text follows.
\end{document}`;
  const { units } = planLatex(source);
  assert.equal(units.length, 3);
  const output = applyLatexUnits(
    source,
    units,
    units.map(({ text }) => translateProse(text)),
  );
  assert.ok(output.includes(String.raw`\textbf{中文译文}`));
  assert.ok(output.includes(String.raw`$t$`));
  assert.ok(
    output.includes("\n\\end{abstract}\nPreamble text stays untouched.\n"),
  );
  assert.ok(output.includes(String.raw`\author{Author Name}`));
  assert.doesNotMatch(
    output,
    /Robot teammates|Another abstract paragraph|The main text follows/,
  );
});

test("a title-page teaser translates the optional caption and preserves its artwork and label", () => {
  const source = String.raw`\documentclass{article}
\teaser[\textbf{A heading with a bracket ] in braces.} The boat reaches $x$.
\label{fig:teaser}]{\centering
\includegraphics[width=.99\linewidth]{figures/teaser.pdf}}
\begin{document}
\maketitle
\end{document}`;
  const { units } = planLatex(source);
  assert.equal(units.length, 1);
  assert.match(units[0].text, /The boat reaches/);
  const output = applyLatexUnits(
    source,
    units,
    units.map(({ text }) => translateProse(text)),
  );
  assert.ok(output.includes(String.raw`\teaser[\textbf{中文译文`));
  assert.ok(output.includes(String.raw`$x$`));
  assert.equal(
    output.slice(output.indexOf("\\label")),
    source.slice(source.indexOf("\\label")),
  );
});

test("pipeline translates an abstract loaded from a preamble input", async () => {
  const abstract = String.raw`% \abstract{An older draft stays untouched.}
\abstract{
Frontier vision-language models help \methodname on $x_i$.
}`;
  const main = String.raw`\documentclass{article}
\newcommand{\methodname}{ScaleVLA}
\input{sec/0_abstract}
\begin{document}
\maketitle
\end{document}`;
  const files = new Map([
    ["main.tex", main],
    ["sec/0_abstract.tex", abstract],
  ]);
  const result = await translateLatexProject(
    files,
    { cacheKey: "fixture", translate: async (text) => translate(text) },
    { read: async () => undefined, write: async () => {} },
    hash,
    () => {},
    () => {},
  );
  assert.equal(result.requested, 1);
  assert.equal(result.files.get("main.tex"), addChineseSupport(main));
  const translated = result.files.get("sec/0_abstract.tex");
  assert.match(
    translated,
    /^% \\abstract\{An older draft stays untouched\.\}\n\\abstract\{/,
  );
  assert.match(translated, /中文译文\s*\\methodname .*\$x_i\$/);
  assert.doesNotMatch(translated, /Frontier vision-language models/);
});

test("the translation pipeline skips the pdfTeX glyph map but still requires paper inputs", async () => {
  for (const glyphMap of ["glyphtounicode", "glyphtounicode.tex"]) {
    const main = String.raw`\documentclass{article}
\input{${glyphMap}}
\begin{document}
\input{section}
\end{document}`;
    const files = new Map([
      ["main.tex", main],
      ["section.tex", "Paper prose."],
    ]);
    const run = () =>
      translateLatexProject(
        files,
        { cacheKey: "glyph-map", translate: async (text) => translate(text) },
        { read: async () => undefined, write: async () => {} },
        hash,
        () => {},
        () => {},
      );
    const result = await run();
    assert.equal(result.requested, 1);
    assert.match(result.files.get("section.tex"), /中文译文/);
    assert.equal(result.files.get("main.tex"), addChineseSupport(main));
    files.delete("section.tex");
    await assert.rejects(run(), /main\.tex → section/);
  }
});

test("pipeline translates reachable prose, retries invalid replies and reuses validated cache", async () => {
  const files = new Map([
    [
      "main.tex",
      String.raw`\documentclass{article}
\input{preamble}
\title{Scientific results}
\begin{document}
\input{sec/introduction}
\end{document}`,
    ],
    ["preamble.tex", String.raw`\newcommand{\method}{My Method}`],
    [
      "sec/introduction.tex",
      "We study $x$ and results.\n\nAnother useful result.",
    ],
    ["unrelated.tex", "Do not translate this file."],
  ]);
  const values = new Map();
  let calls = 0;
  const provider = {
    cacheKey: "fixture",
    translate: async (text) => {
      calls++;
      return calls === 1 ? "invalid reply" : translate(text);
    },
  };
  const cache = {
    read: async (key) => values.get(key),
    write: async (key, text) => {
      values.set(key, text);
    },
  };
  const first = await translateLatexProject(
    files,
    provider,
    cache,
    hash,
    () => {},
    () => {},
  );
  assert.equal(first.requested, 3);
  assert.equal(first.cacheHits, 0);
  assert.equal(calls, 3);
  assert.equal(first.files.get("preamble.tex"), files.get("preamble.tex"));
  assert.equal(first.files.get("unrelated.tex"), files.get("unrelated.tex"));
  assert.ok(first.files.get("sec/introduction.tex").includes("$x$"));
  const second = await translateLatexProject(
    files,
    provider,
    cache,
    hash,
    () => {},
    () => {},
  );
  assert.equal(second.cacheHits, 3);
  assert.equal(calls, 3);
  assert.deepEqual(first.files, second.files);
  await assert.rejects(
    translateLatexProject(
      files,
      provider,
      cache,
      hash,
      () => {},
      () => {
        throw new Error("cancelled");
      },
    ),
    /cancelled/,
  );
});

test("complete paragraphs share a batch while changed extraction reuses only unaffected old cache entries", async () => {
  const source = String.raw`\documentclass{article}
\begin{document}
A result with \textbf{important words} continues with a footnote\footnote{A detailed note.}.

An unchanged paragraph.
\end{document}`;
  const cacheKey = "paragraph-context";
  const key = (unit) =>
    hash(JSON.stringify(["hjfy-lite-v1", cacheKey, unit.text, unit.protected]));
  const unchanged = planLatex(source).units[1];
  const oldFragment = { text: "important words", protected: [] };
  const values = new Map([
    [await key(unchanged), "已缓存段落。\n"],
    [await key(oldFragment), "旧版碎片译文"],
  ]);
  const calls = [];
  const run = () =>
    translateLatexProject(
      new Map([["main.tex", source]]),
      {
        cacheKey,
        translate: async (text) => {
          calls.push(JSON.parse(text));
          return translate(text);
        },
      },
      {
        read: async (key) => values.get(key),
        write: async (key, value) => values.set(key, value),
      },
      hash,
      () => {},
      () => {},
    );
  const first = await run();
  assert.equal(first.requested, 2);
  assert.equal(first.cacheHits, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].segments.length, 1);
  const paragraph = calls[0].segments[0];
  assert.equal(paragraph.id, 1);
  for (const context of ["A result with", "important words", "A detailed note"])
    assert.ok(paragraph.text.includes(context));
  const output = first.files.get("main.tex");
  assert.ok(output.includes("已缓存段落"));
  assert.ok(!output.includes("旧版碎片译文"));
  assert.ok(output.includes(String.raw`\textbf{中文译文}`));
  assert.ok(output.includes(String.raw`\footnote{中文译文}`));
  const second = await run();
  assert.equal(second.cacheHits, 2);
  assert.equal(second.requests, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(first.files, second.files);
});

test("rerunning a failed project reuses successful segments without another model request", async () => {
  const files = new Map([
    [
      "main.tex",
      String.raw`\documentclass{article}
\begin{document}
First useful result.

Second useful result.

\input{last}
\end{document}`,
    ],
    ["last.tex", "Last useful result."],
  ]);
  const values = new Map();
  const cache = {
    read: async (key) => values.get(key),
    write: async (key, value) => {
      values.set(key, value);
    },
  };
  let fail = true;
  const calls = [];
  const provider = {
    cacheKey: "resume-fixture",
    translate: async (text) => {
      calls.push(text);
      return fail && text.includes("Last useful")
        ? "invalid batch"
        : translate(text);
    },
  };
  const run = () =>
    translateLatexProject(
      files,
      provider,
      cache,
      hash,
      () => {},
      () => {},
    );
  await assert.rejects(run(), /last.tex 第 1–1 段：模型未返回有效的批量 JSON/);
  assert.equal(values.size, 2);
  fail = false;
  calls.length = 0;
  const result = await run();
  assert.equal(result.cacheHits, 2);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("Last useful"));
  assert.equal(values.size, 3);
});

test("batches merge uncached paragraphs, keep local tokens, respect limits and preserve per-segment caches", async () => {
  for (const length of [0, 65]) {
    const paragraphs = Array.from(
      { length: 75 },
      (_, i) =>
        `Result ${i}: ` +
        String.raw`\method improves $x_${i}$ and \ref{sec:${i}}. ` +
        "Additional context. ".repeat(length),
    );
    const source =
      "\\documentclass{article}\\begin{document}\n" +
      paragraphs.join("\n\n") +
      "\n\\end{document}";
    const units = planLatex(source).units;
    const values = new Map();
    const cacheKey = `batch-limits-${length}`;
    for (const unit of units.slice(0, 3))
      values.set(
        await hash(
          JSON.stringify(["hjfy-lite-v1", cacheKey, unit.text, unit.protected]),
        ),
        translate(unit.text),
      );
    const calls = [];
    let active = 0,
      maximum = 0;
    const provider = {
      cacheKey,
      translate: async (text) => {
        calls.push(text);
        active++;
        maximum = Math.max(maximum, active);
        const { segments } = JSON.parse(text);
        let markerCount = 0;
        assert.ok(segments.length <= 32);
        for (const segment of segments) {
          const tokens = segment.text.match(/\[\[HJFY_\d+\]\]/g) || [];
          assert.deepEqual(
            tokens,
            tokens.map((_, i) => `[[HJFY_${i}]]`),
          );
          markerCount += tokens.length;
        }
        assert.ok(markerCount <= 48);
        assert.ok(text.length <= 12000);
        assert.ok(!text.includes("Result 0:"));
        await setImmediate();
        active--;
        return translate(text);
      },
    };
    const run = () =>
      translateLatexProject(
        new Map([["main.tex", source]]),
        provider,
        {
          read: async (key) => values.get(key),
          write: async (key, value) => {
            values.set(key, value);
          },
        },
        hash,
        () => {},
        () => {},
      );
    const first = await run();
    assert.equal(first.cacheHits, 3);
    assert.equal(first.requested, 75);
    assert.ok(calls.length < 15);
    assert.equal(maximum, 2);
    assert.equal(values.size, 75);
    if (!length) assert.equal(calls.length, 5);
    const output = first.files.get("main.tex");
    for (let i = 0; i < 75; i++) {
      assert.ok(output.includes(`$x_${i}$`));
      assert.ok(output.includes(`\\ref{sec:${i}}`));
    }
    assert.ok(output.includes(String.raw`\method 中文`));
    const count = calls.length;
    const second = await run();
    assert.equal(second.cacheHits, 75);
    assert.equal(second.requests, 0);
    assert.equal(calls.length, count);
    assert.deepEqual(first.files, second.files);
  }
});

test("marker retry supplies explicit token feedback before accepting a corrected response", async () => {
  const files = new Map([
    [
      "main.tex",
      String.raw`\documentclass{article}\begin{document}A result $x$ is useful.\end{document}`,
    ],
  ]);
  const calls = [];
  const values = new Map();
  const result = await translateLatexProject(
    files,
    {
      cacheKey: "retry-feedback",
      translate: async (text, feedback) => {
        calls.push({ text, feedback });
        return calls.length === 1 ? "结果很有用。" : translate(text);
      },
    },
    {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    },
    hash,
    () => {},
    () => {},
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].feedback, "");
  assert.ok(calls[1].feedback.includes("[[HJFY_0]]"));
  assert.ok(result.files.get("main.tex").includes("$x$"));
  assert.equal(values.size, 1);
});

test("corrupted syntax tokens retry the batch without phrase requests or cache pollution", async () => {
  const files = new Map([
    [
      "main.tex",
      String.raw`\documentclass{article}\begin{document}
First observation $x$ gives a result.

Second observation $y$ confirms the result.
\end{document}`,
    ],
  ]);
  for (const damage of [
    (text) => mapBatch(text, (value) => value.replace("[[HJFY_0]]", "")),
    (text) =>
      mapBatch(text, (value) => value.replace("[[HJFY_0]]", "[[HJFY_1]]")),
    (text) => mapBatch(text, (value) => value + "[[HJFY_99]]"),
  ]) {
    const calls = [],
      values = new Map();
    await assert.rejects(
      translateLatexProject(
        files,
        {
          cacheKey: "broken-batch",
          translate: async (text) => {
            calls.push(text);
            return damage(translate(text));
          },
        },
        {
          read: async (key) => values.get(key),
          write: async (key, value) => {
            values.set(key, value);
          },
        },
        hash,
        () => {},
        () => {},
      ),
      /保护标记/,
    );
    assert.equal(calls.length, 4);
    assert.equal(calls[0], calls[1]);
    assert.ok(calls[0].includes("First observation"));
    assert.ok(calls[0].includes("Second observation"));
    assert.equal(calls[2], calls[3]);
    assert.deepEqual(
      JSON.parse(calls[2]).segments.map((s) => s.id),
      [1],
    );
    assert.equal(
      JSON.parse(calls[2]).segments[0].text,
      JSON.parse(calls[0]).segments[0].text,
      "Shrinking a batch must never split a source paragraph",
    );
    assert.equal(values.size, 0);
  }
});

test("non-JSON models switch to individual paragraphs and reuse validated caches", async () => {
  const paragraphs = Array.from(
    { length: 70 },
    (_, i) => `Result ${i} with $x_${i}$.`,
  );
  const files = new Map([
    [
      "main.tex",
      "\\documentclass{article}\\begin{document}\n" +
        paragraphs.join("\n\n") +
        "\n\\end{document}",
    ],
  ]);
  const values = new Map(),
    singles = [],
    diagnostics = [],
    updates = [];
  let batchCalls = 0;
  const run = () =>
    translateLatexProject(
      files,
      {
        cacheKey: "paragraph-compatibility",
        translate: async (text) => {
          batchCalls++;
          // Reproduce a model that ignores JSON and translates only the first segment.
          return translateProse(JSON.parse(text).segments[0].text);
        },
        translateParagraph: async (text, feedback) => {
          assert.ok(!text.includes('"segments"'));
          assert.equal(feedback, "");
          singles.push(text);
          return translateProse(text);
        },
        diagnostic: async (record) => diagnostics.push(record),
      },
      {
        read: async (key) => values.get(key),
        write: async (key, value) => values.set(key, value),
      },
      hash,
      (text) => updates.push(text),
      () => {},
    );
  const result = await run();
  assert.equal(values.size, 70);
  assert.equal(new Set(singles).size, 70);
  assert.equal(singles.length, 70);
  assert.ok(batchCalls >= 2 && batchCalls <= 4);
  assert.equal(result.requests, batchCalls + singles.length);
  assert.equal(diagnostics.length, batchCalls);
  assert.ok(updates.some((text) => text.includes("改为逐段兼容翻译")));
  for (let i = 0; i < 70; i++)
    assert.ok(result.files.get("main.tex").includes(`$x_${i}$`));
  const second = await run();
  assert.equal(second.cacheHits, 70);
  assert.equal(second.requests, 0);
  assert.deepEqual(result.files, second.files);
});

test("paragraph fallback validates content, bounds retries and honors cancellation", async () => {
  for (const mode of ["markers", "syntax", "empty", "cancel", "transport"]) {
    let batchCalls = 0,
      paragraphCalls = 0,
      cancelled = false;
    const values = new Map(),
      diagnostics = [];
    await assert.rejects(
      translateLatexProject(
        new Map([
          [
            "main.tex",
            String.raw`\documentclass{article}\begin{document}A result with $x$.\end{document}`,
          ],
        ]),
        {
          cacheKey: "invalid-paragraph-" + mode,
          translate: async () => {
            batchCalls++;
            return "译文[[HJFY_0]]";
          },
          translateParagraph: async (_text, feedback) => {
            paragraphCalls++;
            if (paragraphCalls > 1) {
              assert.match(feedback, /without JSON/);
              assert.ok(!feedback.includes("Return valid JSON"));
            }
            if (mode === "cancel") cancelled = true;
            if (mode === "transport") throw modelRequestFailure(401);
            if (mode === "markers") return "丢失公式";
            if (mode === "syntax")
              return String.raw`译文[[HJFY_0]]\input{evil}`;
            if (mode === "empty") return "";
            return "译文[[HJFY_0]]";
          },
          diagnostic: async (record) => diagnostics.push(record),
        },
        {
          read: async (key) => values.get(key),
          write: async (key, value) => values.set(key, value),
        },
        hash,
        () => {},
        () => {
          if (cancelled) throw Error("cancelled");
        },
      ),
      mode === "markers"
        ? /保护标记/
        : mode === "syntax"
          ? /TeX/
          : mode === "empty"
            ? /空译文/
            : mode === "transport"
              ? /401/
              : /cancelled/,
    );
    const immediate = ["cancel", "transport"].includes(mode);
    assert.equal(batchCalls, 2);
    assert.equal(paragraphCalls, immediate ? 1 : 2);
    assert.equal(values.size, 0);
    assert.equal(diagnostics.length, immediate ? 2 : 4);
    if (mode === "markers") {
      assert.match(diagnostics[2].request, /A result/);
      assert.deepEqual(diagnostics[2].issues[0].missing, ["[[HJFY_0]]"]);
      assert.deepEqual(
        diagnostics.map((record) => record.attempt),
        [1, 2, 3, 4],
      );
    }
  }
});

test("batch validation rejects empty segments, injected syntax and text outside JSON and honors cancellation", async () => {
  const files = new Map([
    [
      "main.tex",
      String.raw`\documentclass{article}\begin{document}A useful result.\end{document}`,
    ],
  ]);
  for (const mode of ["empty", "syntax", "outside", "cancel"]) {
    let calls = 0,
      cancelled = false;
    const values = new Map();
    await assert.rejects(
      translateLatexProject(
        files,
        {
          cacheKey: "invalid-batch",
          translate: async (text) => {
            calls++;
            if (mode === "cancel") cancelled = true;
            if (mode === "empty") return text.replace("A useful result.", "");
            if (mode === "syntax")
              return mapBatch(text, () => String.raw`译文\input{evil}`);
            if (mode === "outside")
              return "extra explanation" + translate(text);
            return translate(text);
          },
        },
        {
          read: async (key) => values.get(key),
          write: async (key, value) => {
            values.set(key, value);
          },
        },
        hash,
        () => {},
        () => {
          if (cancelled) throw Error("cancelled");
        },
      ),
      mode === "cancel"
        ? /cancelled/
        : mode === "empty"
          ? /空译文/
          : mode === "outside"
            ? /JSON/
            : /TeX/,
    );
    assert.equal(calls, mode === "cancel" ? 1 : 2);
    assert.equal(values.size, 0);
  }
});

test("marker typography repairs stay confined to complete tokens and never infer missing tokens", () => {
  const unit = planLatex("A result $x$ and $y$ is useful.", true).units[0];
  for (const first of [
    "[[HJFY_0]]",
    String.raw`\[\[HJFY_0\]\]`,
    "［［HJFY_0］］",
    "[ [ HJFY_ 0 ] ]",
    "`[[HJFY_0]]`",
  ]) {
    assert.equal(
      restoreLatex(unit, `结果${first}与[[HJFY_1]]。`),
      "结果$x$与$y$。",
    );
  }
  const literal = String.raw`普通［方括号］和 \[literal\] 不应改动。`;
  assert.equal(normalizeLatexMarkers(literal), literal);
  for (const text of [
    "结果[[HJFY_0]]",
    "结果[[HJFY_0]][[HJFY_2]]",
    "结果[[HJFY_0]][HJFY_1]",
  ])
    assert.throws(() => restoreLatex(unit, text), /保护标记/);
});

test("desktop-style marker restoration accepts reordering and repetitions while rejecting missing and unknown identities", () => {
  const unit = planLatex(
    String.raw`We construct samples $(h_t,A_t,q)$ from trajectory $\tau$ at time $t$ with label $q(\tau)$ and \citep[see]{paper} using \eqref{eq:loss}.`,
    true,
  ).units[0];
  assert.equal(
    restoreLatex(
      unit,
      "在时间步 [[HJFY_2]] 切分轨迹 [[HJFY_1]] 并附加标签 [[HJFY_3]]，构造样本 [[HJFY_0]]，使用 [[HJFY_5]]，参见 [[HJFY_4]]。",
    ),
    String.raw`在时间步 $t$ 切分轨迹 $\tau$ 并附加标签 $q(\tau)$，构造样本 $(h_t,A_t,q)$，使用 \eqref{eq:loss}，参见 \citep[see]{paper}。`,
  );
  for (const invalid of [
    "译文[[HJFY_0]][[HJFY_1]][[HJFY_2]][[HJFY_3]][[HJFY_4]]",
    "译文[[HJFY_0]][[HJFY_1]][[HJFY_2]][[HJFY_3]][[HJFY_4]][[HJFY_99]]",
  ])
    assert.throws(() => restoreLatex(unit, invalid), /保护标记/);
  const parenthesized = planLatex(
    String.raw`A result \(x\) follows \(y\).`,
    true,
  ).units[0];
  assert.equal(
    restoreLatex(parenthesized, "结果[[HJFY_1]]与[[HJFY_0]]"),
    String.raw`结果\(y\)与\(x\)`,
  );
  assert.equal(
    restoreLatex(parenthesized, "结果[[HJFY_1]]与[[HJFY_0]]再用[[HJFY_1]]"),
    String.raw`结果\(y\)与\(x\)再用\(y\)`,
  );
});

test("desktop-style restoration uses token identities rather than relative syntax positions", () => {
  const swap = (text, a, b) =>
    text.replace(/\[\[HJFY_(\d+)\]\]/g, (token, id) =>
      Number(id) === a
        ? `[[HJFY_${b}]]`
        : Number(id) === b
          ? `[[HJFY_${a}]]`
          : token,
    );
  const formatted = planLatex(
    String.raw`The \textbf{first $x$ and $y$} contrasts $z$.`,
    true,
  ).units[0];
  assert.equal(
    restoreLatex(formatted, swap(formatted.text, 1, 2)),
    String.raw`The \textbf{first $y$ and $x$} contrasts $z$.`,
  );
  assert.equal(
    restoreLatex(formatted, swap(formatted.text, 1, 4)),
    String.raw`The \textbf{first $z$ and $y$} contrasts $x$.`,
  );
  for (const boundary of [
    String.raw`\label{anchor}`,
    String.raw`\custom{opaque $z$}`,
    String.raw`\texttt{data\_key}`,
    "% A comment\n",
    String.raw`\looseness=-1`,
    String.raw`{group}`,
  ]) {
    const unit = planLatex(`A formula $x$ ${boundary} follows $y$.`, true)
      .units[0];
    assert.equal(
      restoreLatex(unit, swap(unit.text, 0, unit.protected.length - 1)),
      `A formula $y$ ${boundary} follows $x$.`,
    );
  }
  const footnote = planLatex(
    String.raw`A result $x$ has a note\footnote{A note $y$ and $z$.} ending.`,
    true,
  ).units[0];
  assert.equal(
    restoreLatex(footnote, swap(footnote.text, 0, 2)),
    String.raw`A result $y$ has a note\footnote{A note $x$ and $z$.} ending.`,
  );
  assert.equal(
    restoreLatex(footnote, swap(footnote.text, 2, 3)),
    String.raw`A result $x$ has a note\footnote{A note $z$ and $y$.} ending.`,
  );
});

test("reordered formula output is accepted on the first request, restored by identity and reused from cache", async () => {
  const paragraph = String.raw`We construct training samples $(h_t,A_t,q)$ by slicing each trajectory $\tau\in\mathcal{D}$ at every time step $t$ and attaching its label $q=q(\tau)$.`;
  const source =
    "\\documentclass{article}\\begin{document}" + paragraph + "\\end{document}";
  const response =
    "我们通过在每个时间步 [[HJFY_2]] 对每条轨迹 [[HJFY_1]] 进行切分并附加其标签 [[HJFY_3]]，构造训练样本 [[HJFY_0]]。";
  const values = new Map();
  let calls = 0;
  const diagnostics = [];
  const run = () =>
    translateLatexProject(
      new Map([["main.tex", source]]),
      {
        cacheKey: "reordered-math-cache",
        translate: async (request) => {
          calls++;
          const { segments } = JSON.parse(request);
          return JSON.stringify({
            segments: [{ id: segments[0].id, text: response }],
          });
        },
        diagnostic: async (record) => diagnostics.push(record),
      },
      {
        read: async (key) => values.get(key),
        write: async (key, value) => {
          values.set(key, value);
        },
      },
      hash,
      () => {},
      () => {},
    );
  const first = await run();
  assert.equal(calls, 1);
  assert.equal(first.requests, 1);
  assert.equal(diagnostics.length, 0);
  assert.ok(
    first.files
      .get("main.tex")
      .includes(String.raw`在每个时间步 $t$ 对每条轨迹 $\tau\in\mathcal{D}$`),
  );
  const second = await run();
  assert.equal(second.cacheHits, 1);
  assert.equal(second.requests, 0);
  assert.equal(calls, 1);
  assert.deepEqual(first.files, second.files);
});

const threeParagraphs = new Map([
  [
    "main.tex",
    String.raw`\documentclass{article}
\begin{document}
First useful result $x$.

Second useful result $y$.

Third useful result $z$.
\end{document}`,
  ],
]);

test("batch IDs restore reordered responses without moving translations between paragraphs", async () => {
  const result = await translateLatexProject(
    threeParagraphs,
    {
      cacheKey: "reordered",
      translate: async (text) => {
        const batch = JSON.parse(
          mapBatch(text, (_, id) => `译文${id}[[HJFY_0]]。`),
        );
        batch.segments.reverse();
        return "```json\n" + JSON.stringify(batch) + "\n```";
      },
    },
    { read: async () => undefined, write: async () => {} },
    hash,
    () => {},
    () => {},
  );
  const output = result.files.get("main.tex");
  assert.ok(output.includes("译文1$x$。"));
  assert.ok(output.includes("译文2$y$。"));
  assert.ok(output.includes("译文3$z$。"));
  assert.equal(result.requests, 1);
});

test("partial batch successes cache immediately and retries contain only invalid or missing IDs", async () => {
  for (const mode of ["missing", "marker", "empty"]) {
    const values = new Map(),
      calls = [],
      diagnostics = [];
    const provider = {
      cacheKey: "partial-" + mode,
      diagnostic: async (record) => diagnostics.push(record),
      translate: async (text, feedback) => {
        calls.push({ text, feedback });
        if (calls.length > 1) {
          assert.equal(
            values.size,
            2,
            "Good paragraphs must be cached before retry",
          );
          assert.deepEqual(
            JSON.parse(text).segments.map((s) => s.id),
            [2],
          );
          assert.ok(feedback.includes('"id":2'));
          return translate(text);
        }
        const batch = JSON.parse(translate(text));
        if (mode === "missing") batch.segments.splice(1, 1);
        if (mode === "marker") batch.segments[1].text = "译文[[HJFY_99]]";
        if (mode === "empty") batch.segments[1].text = "";
        return JSON.stringify(batch);
      },
    };
    const cache = {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    };
    const run = () =>
      translateLatexProject(
        threeParagraphs,
        provider,
        cache,
        hash,
        () => {},
        () => {},
      );
    const result = await run();
    assert.equal(result.requests, 2);
    assert.equal(values.size, 3);
    assert.equal(diagnostics.length, 1);
    assert.deepEqual(diagnostics[0].issues[0].expected, ["[[HJFY_0]]"]);
    assert.deepEqual(diagnostics[0].issues[0].missing, ["[[HJFY_0]]"]);
    assert.equal(diagnostics[0].issues[0].id, 2);
    assert.deepEqual(
      Object.keys(diagnostics[0]).sort(),
      [
        "file",
        "batch",
        "attempt",
        "request",
        "response",
        "error",
        "issues",
      ].sort(),
    );
    assert.equal((await run()).cacheHits, 3);
    assert.equal(calls.length, 2);
  }
});

test("invalid batch identity never contaminates cache and diagnostic failures preserve the original error", async () => {
  for (const mode of [
    "duplicate",
    "unknown",
    "string",
    "no-array",
    "malformed",
  ]) {
    let calls = 0,
      writes = 0,
      diagnostics = 0;
    await assert.rejects(
      translateLatexProject(
        threeParagraphs,
        {
          cacheKey: "identity-" + mode,
          ...(mode !== "malformed"
            ? {
                translateParagraph: async () =>
                  assert.fail(
                    "Invalid identities must not enable paragraph mode",
                  ),
              }
            : {}),
          diagnostic: async (record) => {
            diagnostics++;
            assert.ok(record.request.includes("First useful"));
            assert.equal(
              record.issues.length,
              JSON.parse(record.request).segments.length,
            );
            throw Error("Disk unavailable");
          },
          translate: async (text) => {
            calls++;
            const batch = JSON.parse(translate(text));
            if (mode === "duplicate") batch.segments.push(batch.segments[0]);
            if (mode === "unknown") batch.segments[0].id = 99;
            if (mode === "string") batch.segments[0].id = "1";
            if (mode === "no-array") return "{}";
            if (mode === "malformed") return text.slice(0, -1);
            return JSON.stringify(batch);
          },
        },
        {
          read: async () => undefined,
          write: async () => {
            writes++;
          },
        },
        hash,
        () => {},
        () => {},
      ),
      /JSON/,
    );
    assert.equal(calls, 4);
    assert.equal(diagnostics, 4);
    assert.equal(writes, 0);
  }
});

test("failed partial retry retains good paragraphs and reports exact token differences", async () => {
  const values = new Map(),
    calls = [],
    diagnostics = [];
  const provider = {
    cacheKey: "partial-failure",
    diagnostic: async (record) => diagnostics.push(record),
    translate: async (text) => {
      calls.push(JSON.parse(text).segments.map((s) => s.id));
      return mapBatch(translate(text), (value, id) =>
        id === 2 ? "译文[[HJFY_99]][[HJFY_99]]" : value,
      );
    },
  };
  const cache = {
    read: async (key) => values.get(key),
    write: async (key, value) => {
      values.set(key, value);
    },
  };
  await assert.rejects(
    translateLatexProject(
      threeParagraphs,
      provider,
      cache,
      hash,
      () => {},
      () => {},
    ),
    /第 2 段：.*保护标记.*缺失.*未知/,
  );
  assert.deepEqual(calls, [[1, 2, 3], [2]]);
  assert.equal(values.size, 2);
  assert.equal(diagnostics.length, 2);
  assert.deepEqual(diagnostics[1].issues[0].actual, [
    "[[HJFY_99]]",
    "[[HJFY_99]]",
  ]);
  provider.translate = async (text) => {
    assert.deepEqual(
      JSON.parse(text).segments.map((s) => s.id),
      [2],
    );
    return translate(text);
  };
  assert.equal(
    (
      await translateLatexProject(
        threeParagraphs,
        provider,
        cache,
        hash,
        () => {},
        () => {},
      )
    ).cacheHits,
    2,
  );
});

test("dense paragraphs stay whole even when a single paragraph exceeds the marker budget", async () => {
  const dense =
    "Dense results " +
    Array.from({ length: 60 }, (_, i) => `$x_${i}$`).join(" and ") +
    ".";
  const files = new Map([
    [
      "main.tex",
      "\\documentclass{article}\\begin{document}\n" +
        dense +
        "\n\nAnother result $y$.\n\\end{document}",
    ],
  ]);
  const counts = [];
  const result = await translateLatexProject(
    files,
    {
      cacheKey: "dense",
      translate: async (text) => {
        const { segments } = JSON.parse(text);
        counts.push(segments.length);
        return translate(text);
      },
    },
    { read: async () => undefined, write: async () => {} },
    hash,
    () => {},
    () => {},
  );
  assert.deepEqual(counts, [1, 1]);
  assert.equal(result.requested, 2);
  assert.ok(result.files.get("main.tex").includes("$x_59$"));
});

test("HTTP retries distinguish configuration failures, honor bounded Retry-After and stop on cancellation", async () => {
  const now = Date.parse("2026-11-16T00:00:00Z");
  assert.equal(modelRequestFailure(429, "3", now).retryAfterMs, 3000);
  assert.equal(
    modelRequestFailure(503, "Mon, 16 Nov 2026 00:00:05 GMT", now).retryAfterMs,
    5000,
  );
  for (const header of [null, "invalid", "-1", "Sun, 15 Nov 2026 00:00:00 GMT"])
    assert.equal(modelRequestFailure(429, header, now).retryAfterMs, 0);
  assert.equal(modelRequestFailure(429, "999999999", now).retryAfterMs, 30000);
  const delays = [],
    updates = [];
  let calls = 0;
  const result = await retryModelRequest(
    async () => {
      calls++;
      if (calls === 1) throw modelRequestFailure(429, "3", now);
      if (calls === 2) throw modelRequestFailure(503);
      return "recovered";
    },
    async (delay) => delays.push(delay),
    () => {},
    (text) => updates.push(text),
  );
  assert.equal(result, "recovered");
  assert.equal(calls, 3);
  assert.deepEqual(delays, [3000, 2000]);
  assert.ok(updates[0].includes("HTTP 429"));
  for (const status of [0, 408, 425, 429, 500, 502, 503, 504])
    assert.equal(modelRequestFailure(status).retryable, true);
  for (const status of [400, 401, 403, 404, 413, 422]) {
    calls = 0;
    await assert.rejects(
      retryModelRequest(
        async () => {
          calls++;
          throw modelRequestFailure(status);
        },
        async () => assert.fail("Configuration failures must not wait"),
        () => {},
        () => {},
      ),
      new RegExp(`HTTP ${status}`),
    );
    assert.equal(calls, 1);
  }
  let cancelled = false;
  calls = 0;
  await assert.rejects(
    retryModelRequest(
      async () => {
        calls++;
        throw modelRequestFailure(503);
      },
      async () => {
        cancelled = true;
      },
      () => {
        if (cancelled) throw Error("cancelled");
      },
      () => {},
    ),
    /cancelled/,
  );
  assert.equal(calls, 1);
});

test("transport exhaustion is not multiplied by batch validation or shrinking retries", async () => {
  for (const status of [401, 503]) {
    let calls = 0;
    const delays = [];
    await assert.rejects(
      translateLatexProject(
        threeParagraphs,
        {
          cacheKey: "transport-exhaustion",
          translate: () =>
            retryModelRequest(
              async () => {
                calls++;
                throw modelRequestFailure(status);
              },
              async (delay) => delays.push(delay),
              () => {},
              () => {},
            ),
        },
        {
          read: async () => undefined,
          write: async () => assert.fail("No valid translation"),
        },
        hash,
        () => {},
        () => {},
      ),
      new RegExp(`HTTP ${status}`),
    );
    assert.equal(calls, status === 401 ? 1 : 3);
    assert.deepEqual(delays, status === 401 ? [] : [1000, 2000]);
  }
  assert.ok(modelRequestFailure(401) instanceof ModelRequestError);
});

test("failed envelopes shrink once by whole paragraphs and keep unique diagnostic attempts", async () => {
  const calls = [],
    records = [],
    values = new Map();
  const seen = new Map();
  const result = await translateLatexProject(
    threeParagraphs,
    {
      cacheKey: "shrink-envelope",
      diagnostic: async (record) => records.push(record),
      translate: async (text, feedback) => {
        const { segments } = JSON.parse(text);
        calls.push(segments);
        const count = (seen.get(text) || 0) + 1;
        seen.set(text, count);
        if (segments.length > 2 || count === 1) return "invalid JSON";
        // Feedback must describe only this child, never its sibling's IDs.
        const requirements = JSON.parse(feedback.split("Requirements: ")[1]);
        assert.deepEqual(
          requirements.map((s) => s.id),
          segments.map((s) => s.id),
        );
        return translate(text);
      },
    },
    {
      read: async (key) => values.get(key),
      write: async (key, text) => values.set(key, text),
    },
    hash,
    () => {},
    () => {},
  );
  assert.deepEqual(
    calls.map((segments) => segments.map((s) => s.id)),
    [[1, 2, 3], [1, 2, 3], [1, 2], [1, 2], [3], [3]],
  );
  assert.deepEqual(
    records.map((r) => r.attempt),
    [1, 2, 3, 5],
  );
  assert.equal(result.requests, 6);
  assert.equal(values.size, 3);
  for (const segments of calls.slice(2))
    for (const segment of segments)
      assert.equal(
        segment.text,
        calls[0].find((s) => s.id === segment.id).text,
      );
  for (const formula of ["$x$", "$y$", "$z$"])
    assert.ok(result.files.get("main.tex").includes(formula));
});

test("shrinking failed paragraphs keeps earlier valid translations out of all subsequent requests", async () => {
  const values = new Map(),
    ids = [];
  const result = await translateLatexProject(
    threeParagraphs,
    {
      cacheKey: "shrink-partial",
      translate: async (text) => {
        const segments = JSON.parse(text).segments;
        ids.push(segments.map((s) => s.id));
        if (segments.length === 1) return translate(text);
        return mapBatch(translate(text), (value, id) =>
          id === 1 ? value : "缺失保护标记",
        );
      },
    },
    {
      read: async (key) => values.get(key),
      write: async (key, value) => values.set(key, value),
    },
    hash,
    () => {},
    () => {},
  );
  assert.deepEqual(ids, [[1, 2, 3], [2, 3], [2], [3]]);
  assert.equal(values.size, 3);
  assert.equal(result.requested, 3);
});

test("unreadable and unwritable cache entries do not discard valid translations or trigger duplicate calls", async () => {
  let calls = 0,
    reads = 0,
    writes = 0;
  const updates = [];
  const result = await translateLatexProject(
    threeParagraphs,
    {
      cacheKey: "unavailable-cache",
      translate: async (text) => {
        calls++;
        return translate(text);
      },
    },
    {
      read: async () => {
        reads++;
        throw Error("Cache damaged");
      },
      write: async () => {
        writes++;
        throw Error("Cache unavailable");
      },
    },
    hash,
    (text) => updates.push(text),
    () => {},
  );
  assert.equal(calls, 1);
  assert.equal(reads, 3);
  assert.equal(writes, 3);
  assert.equal(result.cacheHits, 0);
  assert.ok(result.files.get("main.tex").includes("中文译文"));
  assert.equal(updates.filter((s) => s.includes("无法读取")).length, 1);
  assert.equal(updates.filter((s) => s.includes("无法写入")).length, 1);
});

test("API contract handles both protocols, rejects truncated output and keeps credentials out of bodies", () => {
  const config = {
    baseUrl: "https://example.test/v1/",
    model: "model-name",
    protocol: "chat-completions",
    key: "secret",
  };
  const chat = modelRequest(config, "text");
  for (const invalid of [null, "not JSON", []])
    assert.throws(() => modelResponse(config.protocol, invalid), /API JSON/);
  assert.throws(
    () => modelRequest({ ...config, baseUrl: "" }, "text"),
    /API 基础地址/,
  );
  assert.equal(chat.url, "https://example.test/v1/chat/completions");
  assert.ok(
    modelRequest(
      config,
      "text",
      "Copy tokens exactly",
    ).body.messages[0].content.endsWith("Copy tokens exactly"),
  );
  assert.ok(!JSON.stringify(chat).includes("secret"));
  for (const protocol of ["chat-completions", "responses"]) {
    const request = modelRequest(
      { ...config, protocol },
      "A paragraph [[HJFY_0]]",
      "Retry feedback",
      "paragraph",
    );
    const instructions =
      protocol === "responses"
        ? request.body.instructions
        : request.body.messages[0].content;
    const input =
      protocol === "responses"
        ? request.body.input
        : request.body.messages[1].content;
    assert.equal(input, "A paragraph [[HJFY_0]]");
    assert.match(instructions, /without JSON/);
    assert.ok(instructions.endsWith("Retry feedback"));
    assert.ok(!JSON.stringify(request).includes("secret"));
  }
  assert.equal(
    modelResponse(config.protocol, {
      choices: [{ finish_reason: "stop", message: { content: "译文" } }],
    }),
    "译文",
  );
  assert.throws(
    () =>
      modelResponse(config.protocol, {
        choices: [{ finish_reason: "length", message: { content: "译文" } }],
      }),
    /截断/,
  );
  config.protocol = "responses";
  assert.ok(
    modelRequest(
      config,
      "text",
      "Copy tokens exactly",
    ).body.instructions.endsWith("Copy tokens exactly"),
  );
  assert.equal(
    modelRequest(config, "text").url,
    "https://example.test/v1/responses",
  );
  assert.equal(
    modelResponse(config.protocol, {
      status: "completed",
      output: [
        { type: "message", content: [{ type: "output_text", text: "译文" }] },
      ],
    }),
    "译文",
  );
  assert.throws(
    () => modelResponse(config.protocol, { status: "incomplete", output: [] }),
    /未完成/,
  );
  assert.throws(
    () => modelRequest({ ...config, baseUrl: "http://remote.test/v1" }, "text"),
    /HTTPS/,
  );
  assert.throws(
    () =>
      modelRequest(
        { ...config, baseUrl: "https://user:secret@example.test/v1" },
        "text",
      ),
    /密钥/,
  );
});
