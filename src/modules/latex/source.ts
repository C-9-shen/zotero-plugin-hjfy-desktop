/** A conservative TeX scanner: translate prose, leave executable syntax intact. */
export interface LatexUnit {
  start: number;
  end: number;
  text: string;
  protected: string[];
}

export class LatexMarkerError extends Error {
  constructor() {
    super("模型改动了 LaTeX 保护标记。");
  }
}

// Some document classes collect these fields before \begin{document}.
const FRONT_MATTER_COMMANDS = new Set(["title", "subtitle", "abstract"]);

// Keep texttt opaque: filenames, dataset keys and code must remain verbatim.
const BLOCK_TEXT_COMMANDS = new Set(
  "title subtitle section subsection subsubsection paragraph subparagraph chapter part caption captionof subcaption abstract keywords".split(
    " ",
  ),
);
const INLINE_TEXT_COMMANDS = new Set(
  "footnote thanks textbf textit emph textrm textsf textnormal textup textsl textsc underline textcolor".split(
    " ",
  ),
);
const CAPTION_COMMANDS = new Set(["caption", "captionof", "subcaption"]);
const OPAQUE_ENVIRONMENTS = new Set(
  "equation equation* align align* aligned gather gather* multline multline* displaymath math eqnarray eqnarray* verbatim verbatim* Verbatim lstlisting minted tikzpicture picture tabular tabular* tabularx array thebibliography filecontents filecontents* comment".split(
    " ",
  ),
);
const INTEGER_PARAMETERS = new Set(
  "looseness tolerance pretolerance hbadness vbadness linepenalty hyphenpenalty exhyphenpenalty clubpenalty widowpenalty displaywidowpenalty brokenpenalty interlinepenalty hangafter".split(
    " ",
  ),
);

function groupEnd(source: string, start: number): number {
  const open = source[start];
  const close = open === "{" ? "}" : "]";
  let depth = 1;
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "%") {
      const end = source.indexOf("\n", i);
      i = end < 0 ? source.length : end;
    } else if (open === "[" && source[i] === "{") {
      i = groupEnd(source, i) - 1;
    } else if (source[i] === open) depth++;
    else if (source[i] === close && --depth === 0) return i + 1;
  }
  throw new Error("LaTeX 源码存在未闭合的参数。");
}

function commandAt(source: string, start: number) {
  const match = /^\\([a-zA-Z@]+\*?|[^\r\n])/.exec(source.slice(start));
  return match
    ? { name: match[1].replace(/\*$/, ""), end: start + match[0].length }
    : null;
}

/** Comments and verbatim are removed only for structural discovery. */
export function stripLatexComments(source: string): string {
  return source.replace(
    /\\verb\*?([^\w\s])[^\r\n]*?\1|\\[%\\]|%[^\r\n]*/g,
    (text) =>
      text.startsWith("%") || text.startsWith("\\verb")
        ? " ".repeat(text.length)
        : text,
  );
}

/** Mask examples and generated files while retaining source offsets. */
export function maskLatexExamples(source: string): string {
  return stripLatexComments(source).replace(
    /\\begin\s*\{(verbatim\*?|Verbatim|lstlisting|minted|filecontents\*?|comment)\}[\s\S]*?\\end\s*\{\1\}/g,
    (text) => text.replace(/[^\r\n]/g, " "),
  );
}

/** Recognize one-argument macros that only wrap text in braces/font/color. */
export function discoverTextMacros(sources: Iterable<string>): Set<string> {
  const macros = new Set<string>();
  for (const source of sources) {
    const clean = maskLatexExamples(source);
    for (const match of clean.matchAll(
      /\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand)\*?\s*(?:\{\s*\\([a-zA-Z@]+)\s*\}|\\([a-zA-Z@]+))\s*\[\s*1\s*\]\s*(?=\{)/g,
    )) {
      const opening = match.index + match[0].length;
      const definition = clean.slice(opening + 1, groupEnd(clean, opening) - 1);
      // No default arguments, extra text, executable commands, or repeated
      // parameters: code/path macros must stay opaque even if named "change".
      if ((definition.match(/#1/g) || []).length !== 1) continue;
      const rest = definition
        .replace(
          /\\(?:textcolor|color)\s*(?:\[[^[\]{}]*\]\s*)?\{[^{}\\#]*\}/g,
          "",
        )
        .replace(
          /\\(?:textbf|textit|emph|textrm|textsf|textnormal|textup|textsl|textsc|underline)\b/g,
          "",
        )
        .replace(/#1|[{}\s]/g, "");
      if (!rest) macros.add(match[1] || match[2]);
    }
  }
  return macros;
}

export function findMainFile(
  files: Map<string, string>,
  configured = "",
): string {
  if (configured) {
    if (
      !files.has(configured) ||
      !/\\documentclass\b/.test(stripLatexComments(files.get(configured)!))
    )
      throw new Error("指定的 LaTeX 主文件不存在或没有 documentclass。");
    return configured;
  }
  const candidates = [...files].filter(([, text]) =>
    /\\documentclass\b/.test(stripLatexComments(text)),
  );
  if (candidates.length === 1) return candidates[0][0];
  const main = candidates.filter(([name]) => /(^|\/)main\.tex$/i.test(name));
  if (main.length === 1) return main[0][0];
  throw new Error(
    `无法唯一确定 LaTeX 主文件，请在轻量后端设置中填写相对路径。候选：${candidates.map(([name]) => name).join("、") || "无"}`,
  );
}

export function resolveTexInput(
  from: string,
  input: string,
  files: Map<string, string>,
  root = from,
): string {
  if (/^[/\\]|[:\\#]/.test(input))
    throw new Error(`不支持的 LaTeX 引用路径：${input}`);
  const resolve = (parent: string) => {
    const parts = parent.split("/").slice(0, -1);
    for (const part of input.split("/")) {
      if (part === "..") {
        if (!parts.length) throw new Error("LaTeX 引用超出项目目录。");
        parts.pop();
      } else if (part && part !== ".") parts.push(part);
    }
    const path = parts.join("/");
    return files.has(path) ? path : `${path}.tex`;
  };
  // TeX resolves normal input paths from the compilation working directory.
  const candidates = [resolve(root), resolve(from)];
  const found = candidates.find((name) => files.has(name));
  if (!found) throw new Error(`未找到 LaTeX 引用文件：${from} → ${input}`);
  return found;
}

export function planLatex(
  source: string,
  fragment = false,
  textMacros: ReadonlySet<string> = discoverTextMacros([source]),
): { units: LatexUnit[]; inputs: { path: string; body: boolean }[] } {
  const units: LatexUnit[] = [];
  const inputs: { path: string; body: boolean }[] = [];
  let body = fragment;
  let start = 0;
  let text = "";
  let protectedParts: string[] = [];
  let prose = "";
  const protect = (value: string) => {
    text += `[[HJFY_${protectedParts.length}]]`;
    protectedParts.push(value);
  };
  const flush = (end: number) => {
    if (/[a-zA-Z]{2,}/.test(prose))
      units.push({ start, end, text, protected: protectedParts });
    start = end;
    text = "";
    prose = "";
    protectedParts = [];
  };
  const scan = (
    from: number,
    to: number,
    active: boolean,
    inline = false,
    captionsOnly = false,
  ) => {
    let inPreambleAbstract = false;
    for (let i = from; i < to; ) {
      const char = source[i];
      if (char === "%") {
        const newline = source.indexOf("\n", i);
        const end = newline < 0 ? to : Math.min(to, newline + 1);
        protect(source.slice(i, end));
        i = end;
      } else if (/^\r?\n[\t ]*\r?\n/.test(source.slice(i))) {
        const blank = /^\r?\n[\t ]*\r?\n/.exec(source.slice(i))![0];
        if (inline) protect(blank);
        else flush(i);
        i += blank.length;
        if (!inline) start = i;
      } else if (
        char === "$" ||
        source.startsWith("\\(", i) ||
        source.startsWith("\\[", i)
      ) {
        const delimiter =
          char === "$"
            ? source[i + 1] === "$"
              ? "$$"
              : "$"
            : source.slice(i, i + 2);
        const close =
          delimiter === "\\(" ? "\\)" : delimiter === "\\[" ? "\\]" : delimiter;
        let end = i + delimiter.length;
        for (; end < to; end++) {
          if (source.startsWith(close, end)) break;
          if (source[end] === "\\") end++;
        }
        if (end >= to) throw new Error("LaTeX 公式未闭合。");
        end += close.length;
        const block = !inline && (delimiter === "$$" || delimiter === "\\[");
        if (block) flush(i);
        protect(source.slice(i, end));
        if (block) flush(end);
        i = end;
      } else if (char === "\\") {
        const command = commandAt(source, i);
        if (!command) {
          protect(char);
          i++;
          continue;
        }
        let end = command.end;
        if (INTEGER_PARAMETERS.has(command.name)) {
          const assignment = /^\s*=?\s*[+-]?\d+/.exec(source.slice(end));
          if (assignment) end += assignment[0].length;
        } else if (["def", "gdef", "edef", "xdef"].includes(command.name)) {
          const opening = source.indexOf("{", end);
          if (opening < 0) throw new Error("LaTeX 宏定义不完整。");
          end = groupEnd(source, opening);
        } else if (command.name === "csname") {
          const close = source.indexOf("\\endcsname", end);
          if (close < 0) throw new Error("LaTeX csname 未闭合。");
          end = close + "\\endcsname".length;
        } else if (command.name === "verb") {
          const delimiter = source[end];
          const close = source.indexOf(delimiter, end + 1);
          if (close < 0 || /[\r\n]/.test(source.slice(end, close)))
            throw new Error("LaTeX verb 未闭合。");
          end = close + 1;
        } else {
          const groups: { start: number; end: number; open: string }[] = [];
          const textCommand =
            BLOCK_TEXT_COMMANDS.has(command.name) ||
            INLINE_TEXT_COMMANDS.has(command.name) ||
            textMacros.has(command.name);
          // fancyreport stores the teaser caption in [] and the artwork in {}.
          const teaser = command.name === "teaser";
          const argumentLimit = [
            "captionof",
            "textcolor",
            "IEEEPARstart",
          ].includes(command.name)
            ? 2
            : textCommand ||
                teaser ||
                ["input", "include", "end", "color"].includes(command.name)
              ? 1
              : Infinity;
          let bracedArguments = 0;
          for (;;) {
            if (command.name === "par") break;
            const next = /^\s*/.exec(source.slice(end))![0].length + end;
            if (!["{", "["].includes(source[next])) break;
            // A list item's braced prose is content, not a command argument.
            if (command.name === "item" && source[next] !== "[") break;
            const group = {
              start: next,
              end: groupEnd(source, next),
              open: source[next],
            };
            groups.push(group);
            end = group.end;
            if (
              (group.open === "{" && ++bracedArguments === argumentLimit) ||
              command.name === "item" ||
              command.name === "twocolumn"
            )
              break;
          }
          const argument = groups.filter((group) => group.open === "{")[
            ["captionof", "textcolor"].includes(command.name) ? 1 : 0
          ];
          const value = argument
            ? source.slice(argument.start + 1, argument.end - 1)
            : "";
          // Title layouts put executable content in an optional argument.
          const titleLayout =
            command.name === "twocolumn" && groups[0]?.open === "[";
          // Only captions are prose inside otherwise opaque zero-argument macros.
          const definition = groups.at(-1);
          const captionMacro =
            [
              "newcommand",
              "renewcommand",
              "providecommand",
              "DeclareRobustCommand",
            ].includes(command.name) &&
            /^\s*\\[a-zA-Z@]+\s*$/.test(value) &&
            (groups.length === 2 ||
              (groups.length === 3 &&
                groups[1].open === "[" &&
                /^\s*0\s*$/.test(
                  source.slice(groups[1].start + 1, groups[1].end - 1),
                ))) &&
            definition?.open === "{" &&
            /(?<!\\)\\(?:caption(?:of)?|subcaption)\b/.test(
              maskLatexExamples(
                source.slice(definition.start + 1, definition.end - 1),
              ),
            );
          if (command.name === "IEEEPARstart" && active) {
            // IEEE drop caps split a word across two arguments (R + ecent).
            // Present both parts in their paragraph while keeping the syntax.
            let cursor = i;
            for (const group of groups.filter((group) => group.open === "{")) {
              protect(source.slice(cursor, group.start + 1));
              scan(group.start + 1, group.end - 1, true, true);
              cursor = group.end - 1;
            }
            protect(source.slice(cursor, end));
            i = end;
            continue;
          } else if ((titleLayout || captionMacro) && !inline) {
            const content = titleLayout ? groups[0] : definition!;
            flush(i);
            start = content.start + 1;
            scan(
              start,
              content.end - 1,
              titleLayout && active,
              false,
              captionMacro || captionsOnly,
            );
            flush(content.end - 1);
            start = end;
            i = end;
            continue;
          } else if (command.name === "g@addto@macro" && !inline && active) {
            // The next control sequence names the target; its group is content.
            const targetStart = /^\s*/.exec(source.slice(end))![0].length + end;
            const target = commandAt(source, targetStart);
            const opening =
              target &&
              /^\s*/.exec(source.slice(target.end))![0].length + target.end;
            if (
              target?.name === "@maketitle" &&
              opening &&
              source[opening] === "{"
            ) {
              end = groupEnd(source, opening);
              flush(i);
              start = opening + 1;
              scan(start, end - 1, true);
              flush(end - 1);
              start = end;
              i = end;
              continue;
            }
          } else if (
            command.name === "begin" &&
            OPAQUE_ENVIRONMENTS.has(value)
          ) {
            const marker = `\\end{${value}}`;
            const close = source.indexOf(marker, end);
            if (close < 0) throw new Error(`LaTeX 环境未闭合：${value}`);
            end = close + marker.length;
            if (!inline) {
              flush(i);
              start = end;
              i = end;
              continue;
            }
          } else if (
            (command.name === "begin" || command.name === "end") &&
            value === "document" &&
            !inline
          ) {
            end = argument!.end;
            flush(i);
            protect(source.slice(i, end));
            flush(end);
            body = command.name === "begin";
            active = body;
            i = end;
            continue;
          } else if (
            !inline &&
            !captionsOnly &&
            value === "abstract" &&
            ((!active && command.name === "begin") ||
              (inPreambleAbstract && command.name === "end"))
          ) {
            flush(i);
            start = end;
            inPreambleAbstract = command.name === "begin";
            active = inPreambleAbstract;
            i = end;
            continue;
          } else if (
            (command.name === "input" || command.name === "include") &&
            argument &&
            !captionsOnly
          ) {
            const path = value.trim();
            // This pdfTeX glyph map is removed from the XeTeX compile copy.
            if (
              command.name !== "input" ||
              !/^glyphtounicode(?:\.tex)?$/.test(path)
            )
              inputs.push({ path, body: active });
            if (!inline) {
              flush(i);
              start = end;
              i = end;
              continue;
            }
          } else if (
            (command.name === "input" || command.name === "include") &&
            !captionsOnly
          ) {
            throw new Error("轻量后端要求 input/include 使用花括号参数。");
          } else if (teaser && groups[0]?.open === "[" && argument && !inline) {
            const caption = groups[0];
            flush(i);
            start = caption.start + 1;
            scan(start, caption.end - 1, true, true);
            flush(caption.end - 1);
            start = end;
            i = end;
            continue;
          } else if (
            textCommand &&
            argument &&
            (active ||
              (captionsOnly
                ? CAPTION_COMMANDS.has(command.name)
                : FRONT_MATTER_COMMANDS.has(command.name)))
          ) {
            if (
              INLINE_TEXT_COMMANDS.has(command.name) ||
              textMacros.has(command.name) ||
              inline
            ) {
              // Keep inline prose in its paragraph while protecting the command,
              // options and braces independently of the translatable argument.
              protect(source.slice(i, argument.start + 1));
              scan(argument.start + 1, argument.end - 1, true, true);
              protect(source.slice(argument.end - 1, end));
            } else {
              flush(i);
              start = argument.start + 1;
              scan(argument.start + 1, argument.end - 1, true);
              flush(argument.end - 1);
              start = end;
            }
            i = end;
            continue;
          } else if (
            !inline &&
            ["begin", "end", "item", "par"].includes(command.name)
          ) {
            flush(i);
            start = end;
            i = end;
            continue;
          }
        }
        protect(source.slice(i, end));
        i = end;
      } else if (!active || /[{}&#_^~]/.test(char)) {
        protect(char);
        i++;
      } else {
        text += char;
        prose += char;
        i++;
      }
    }
  };
  scan(0, source.length, body);
  flush(source.length);
  return { units, inputs };
}

/** Only repair token typography; never infer a missing token or its position. */
export function normalizeLatexMarkers(text: string): string {
  return text
    .replace(
      /\\?[[［]\s*\\?[[［]\s*HJFY_\s*(\d+)\s*\\?[\]］]\s*\\?[\]］]/g,
      "[[HJFY_$1]]",
    )
    .replace(/`(\[\[HJFY_\d+\]\])`/g, "$1");
}

/** Preserve TeX token boundaries only where restored parts are joined. */
function joinLatex(left: string, right: string): string {
  // A protected backslash at a source line ending means control space.
  // The model can drop that newline; keep the next character out of the command.
  if (/(?:^|[^\\])(?:\\\\)*\\$/.test(left) && /^\S/.test(right))
    return left + " " + right;
  return /(?:^|[^\\])(?:\\\\)*\\[a-zA-Z@]+$/.test(left) &&
    /^[\p{L}\p{M}]/u.test(right)
    ? left + " " + right
    : left + right;
}

export function restoreLatex(unit: LatexUnit, translated: string): string {
  if (typeof translated !== "string" || !translated.trim())
    throw new Error("模型返回空译文。");
  translated = normalizeLatexMarkers(translated);
  const expected = unit.protected.map((_, index) => `[[HJFY_${index}]]`);
  const actual = translated.match(/\[\[HJFY_\d+\]\]/g) || [];
  const found = new Set(actual);
  // Match the desktop engine: restore by name, require coverage, reject unknown
  // placeholders. Reordering and repeated occurrences are accepted.
  const known = new Set(expected);
  if (
    !expected.every((id) => found.has(id)) ||
    actual.some((id) => !known.has(id))
  )
    throw new LatexMarkerError();
  const prose = translated.replace(/\[\[HJFY_\d+\]\]/g, "");
  if (unit.text.replace(/\[\[HJFY_\d+\]\]/g, "").trim() && !prose.trim())
    throw new Error("模型返回空译文。");
  // Literal prose punctuation (e.g. a model translating "half" as "50%")
  // is escaped below. Accept existing escapes without escaping them twice.
  const syntax = translated.replace(/\[\[HJFY_\d+\]\]|\\[%&#_]|[%&#_]/g, "");
  if (/[\\{}$^~]/.test(syntax) || /\[\[HJFY_|```/.test(prose))
    throw new Error("模型在译文中引入了未转义的 TeX 语法。");
  let restored = "";
  let end = 0;
  for (const match of translated.matchAll(
    /\[\[HJFY_(\d+)\]\]|\\[%&#_]|[%&#_]/g,
  )) {
    restored = joinLatex(restored, translated.slice(end, match.index));
    const part =
      match[1] === undefined
        ? match[0].startsWith("\\")
          ? match[0]
          : `\\${match[0]}`
        : unit.protected[Number(match[1])];
    restored = joinLatex(restored, part);
    end = match.index + match[0].length;
  }
  return joinLatex(restored, translated.slice(end));
}

export function applyLatexUnits(
  source: string,
  units: LatexUnit[],
  translations: string[],
): string {
  if (translations.length !== units.length)
    throw new Error("译文段落数量不匹配。");
  for (let i = units.length - 1; i >= 0; i--) {
    source = joinLatex(
      joinLatex(
        source.slice(0, units[i].start),
        restoreLatex(units[i], translations[i]),
      ),
      source.slice(units[i].end),
    );
  }
  return source;
}

export function addChineseSupport(source: string): string {
  const clean = stripLatexComments(source);
  if (
    /\\(?:documentclass(?:\[[^\]]*\])?\{ctex|usepackage(?:\[[^\]]*\])?\{[^}]*\bctex\b)/.test(
      clean,
    )
  )
    return source;
  const command = /\\documentclass(?:\s*\[[^\]]*\])?\s*\{[^}]+\}/.exec(clean);
  if (!command) throw new Error("LaTeX 主文件缺少 documentclass。");
  const offset = command.index + command[0].length;
  return (
    source.slice(0, offset) +
    "\n\\usepackage[UTF8,fontset=fandol]{ctex}\n" +
    source.slice(offset)
  );
}
