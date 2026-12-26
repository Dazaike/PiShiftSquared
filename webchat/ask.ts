/** omp's `ask` tool sends one HTML `<form>`. This turns it into OpenCode form fields, and answers back into form data. */

import type { FormAnswer, FormField, FormOption } from "./wire";

interface Element {
  tag: string;
  attrs: Record<string, string>;
  children: (Element | string)[];
  parent: Element | null;
}

export interface AskForm {
  fields: FormField[];
  /** Lone checkboxes: field key -> the value submitted when ticked. */
  checkboxValues: Map<string, string>;
  hidden: Record<string, string>;
}

export interface Question {
  question: string;
  header: string;
  options: { label: string; description?: string }[];
  multiple?: boolean;
}

const TOKEN = /<!--[\s\S]*?-->|<\/?[a-zA-Z](?:"[^"]*"|'[^']*'|[^'">])*>|<![^>]*>|[^<]+|</g;
const TAG = /^<(\/)?([a-zA-Z][^\s/>]*)([\s\S]*?)\/?>$/;
const ATTRIBUTE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const VOID_TAGS = new Set(["input", "img", "br", "hr", "meta", "link", "source"]);
const CONTROL_TAGS = new Set(["input", "select", "textarea"]);
const CAPTION_TAGS = new Set(["p", "label", "legend", "h1", "h2", "h3", "h4", "h5", "h6"]);
const INLINE_TAGS = new Set(["a", "b", "br", "code", "em", "i", "kbd", "mark", "small", "span", "strong", "sub", "sup", "u"]);
const BLOCK_TAGS = new Set(["ul", "ol", "pre", "table"]);
/** Elements that only group others: their content is read piece by piece. */
const CONTAINER_TAGS = new Set(["form", "fieldset", "div", "section", "article", "header", "footer", "main", "blockquote", "booldeck", "details", "figure"]);
const SKIPPED_TAGS = new Set(["script", "style", "button", "option"]);
const ESCAPED = /[\\`*_\[\]<>#|~]/g;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, name: string) => {
    if (name[0] !== "#") return Object.hasOwn(ENTITIES, name) ? ENTITIES[name]! : match;
    const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function parseHtml(html: string): Element {
  const root: Element = { tag: "#root", attrs: {}, children: [], parent: null };
  let current = root;
  for (const [token] of html.matchAll(TOKEN)) {
    if (token.startsWith("<!")) continue;
    const tag = token.length > 1 ? TAG.exec(token) : null;
    if (!tag) {
      current.children.push(decode(token));
      continue;
    }
    const name = tag[2]!.toLowerCase();
    if (tag[1]) {
      let open: Element | null = current;
      while (open && open.tag !== name) open = open.parent;
      if (open?.parent) current = open.parent;
      continue;
    }
    if (name === "option" && current.tag === "option") current = current.parent!;
    const attrs: Record<string, string> = {};
    for (const match of tag[3]!.matchAll(ATTRIBUTE)) {
      attrs[match[1]!.toLowerCase()] = decode(match[2] ?? match[3] ?? match[4] ?? "");
    }
    const element: Element = { tag: name, attrs, children: [], parent: current };
    current.children.push(element);
    if (!VOID_TAGS.has(name) && !token.endsWith("/>")) current = element;
  }
  return root;
}

/** Visible text, without the contents of controls. */
function textContent(element: Element): string {
  let out = "";
  for (const child of element.children) {
    if (typeof child === "string") out += child;
    else if (!CONTROL_TAGS.has(child.tag)) out += ` ${textContent(child)} `;
  }
  return out.replace(/\s+/g, " ").trim();
}

function walk(element: Element, visit: (element: Element) => void): void {
  for (const child of element.children) {
    if (typeof child === "string") continue;
    visit(child);
    walk(child, visit);
  }
}

function hasControl(element: Element): boolean {
  return element.children.some(
    (child) => typeof child !== "string" && (CONTROL_TAGS.has(child.tag) || hasControl(child)),
  );
}

function ancestor(element: Element, tag: string): Element | null {
  let current = element.parent;
  while (current && current.tag !== tag) current = current.parent;
  return current;
}

/** A stretch of the form's text: as read, and as markdown. */
interface Piece {
  /** The element it renders, so a field's caption is not repeated. */
  element?: Element;
  plain: string;
  markdown: string;
}

/** The text of `element` exactly as written. */
function rawText(element: Element): string {
  return element.children.map((child) => (typeof child === "string" ? child : child.tag === "br" ? "\n" : rawText(child))).join("");
}

/** A backtick fence longer than any run of backticks in `text`. */
function fence(text: string, shortest: number): string {
  return "`".repeat(Math.max(shortest, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)));
}

/** `nodes` as running text, controls left out, spacing not yet tidied. */
function inlineText(nodes: (Element | string)[]): { plain: string; markdown: string } {
  let plain = "";
  let markdown = "";
  for (const node of nodes) {
    if (typeof node === "string") {
      const text = node.replace(/\s+/g, " ");
      plain += text;
      markdown += text.replace(ESCAPED, "\\$&");
    } else if (node.tag === "br") {
      plain += "\n";
      markdown += "\\\n";
    } else if (node.tag === "img" || node.tag === "svg") {
      const title = node.children.find((child): child is Element => typeof child !== "string" && child.tag === "title");
      const alt = node.tag === "img" ? node.attrs.alt : title && rawText(title).trim();
      const text = alt ? `(picture: ${alt})` : "(picture)";
      plain += text;
      markdown += `*${text.replace(ESCAPED, "\\$&")}*`;
    } else if (node.tag === "code" || node.tag === "kbd") {
      const code = rawText(node).replace(/\s+/g, " ");
      const ticks = fence(code, 1);
      const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
      plain += code;
      markdown += code && `${ticks}${pad}${code}${pad}${ticks}`;
    } else if (!CONTROL_TAGS.has(node.tag) && !SKIPPED_TAGS.has(node.tag)) {
      const inner = inlineText(node.children);
      const mark = node.tag === "b" || node.tag === "strong" ? "**" : node.tag === "em" || node.tag === "i" ? "*" : "";
      const href = node.tag === "a" ? node.attrs.href?.replace(/[ ()]/g, (c) => (c === " " ? "%20" : c === "(" ? "%28" : "%29")) : undefined;
      const [, lead, core, tail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner.markdown)!;
      const marked = !core ? inner.markdown : href ? `${lead}[${core}](${href})${tail}` : `${lead}${mark}${core}${mark}${tail}`;
      const gap = INLINE_TAGS.has(node.tag) ? "" : " ";
      plain += gap + inner.plain + gap;
      markdown += gap + marked + gap;
    }
  }
  return { plain, markdown };
}

function inline(nodes: (Element | string)[]): { plain: string; markdown: string } {
  const tidy = (text: string) =>
    text
      .replace(/ {2,}/g, " ")
      .replace(/ *(\\?\n) */g, "$1")
      .replace(/^(?:\s|\\\n)+|(?:\s|\\\n)+$/g, "");
  const { plain, markdown } = inlineText(nodes);
  // A line that only looks like a list item stays text.
  return { plain: tidy(plain), markdown: tidy(markdown).replace(/^([-+])(?=\s)/gm, "\\$1").replace(/^(\d+)([.)])(?=\s)/gm, "$1\\$2") };
}

function list(element: Element): string {
  let number = Number(element.attrs.start ?? 1);
  const lines: string[] = [];
  const nest = (child: Element) => lines.push(block(child).markdown.replace(/^/gm, "   "));
  for (const item of element.children) {
    if (typeof item === "string") continue;
    if (item.tag !== "li") {
      nest(item);
      continue;
    }
    const nested = item.children.filter((child): child is Element => typeof child !== "string" && BLOCK_TAGS.has(child.tag));
    const text = inline(item.children.filter((child) => !nested.includes(child as Element))).markdown;
    lines.push((element.tag === "ol" ? `${number++}. ` : "- ") + text.replace(/\n/g, "\n   "));
    nested.forEach(nest);
  }
  return lines.join("\n");
}

function table(element: Element): string {
  const rows: string[][] = [];
  let caption = "";
  walk(element, (child) => {
    if (child.tag === "caption") caption = inline(child.children).markdown;
    if (child.tag !== "tr") return;
    rows.push(
      child.children
        .filter((cell): cell is Element => typeof cell !== "string" && (cell.tag === "th" || cell.tag === "td"))
        .map((cell) => inline(cell.children).markdown.replace(/\\?\n/g, " ").replace(/(?<!\\)\|/g, "\\|")),
    );
  });
  if (!rows.length) return caption;
  const width = Math.max(...rows.map((row) => row.length));
  const line = (row: string[]) => `| ${Array.from({ length: width }, (_, column) => row[column] ?? "").join(" | ")} |`;
  const [head, ...body] = rows;
  const lines = [line(head!), `|${" --- |".repeat(width)}`, ...body.map(line)].join("\n");
  return caption ? `${caption}\n\n${lines}` : lines;
}

/** An element that holds no control, as one paragraph, list, table or code block. */
function block(element: Element): Piece {
  const whole = (markdown: string): Piece => ({ element, plain: markdown, markdown });
  if (element.tag === "ul" || element.tag === "ol") return whole(list(element));
  if (element.tag === "table") return whole(table(element));
  if (element.tag === "pre") {
    const code = element.children.find((child): child is Element => typeof child !== "string" && child.tag === "code");
    const language = /(?:^|\s)(?:language-(\S+)|(mermaid)(?!\S))/.exec(`${element.attrs.class ?? ""} ${code?.attrs.class ?? ""}`);
    const text = rawText(element).replace(/^\r?\n/, "").replace(/\s+$/, "");
    const ticks = fence(text, 3);
    return whole(`${ticks}${language?.[1] ?? language?.[2] ?? ""}\n${text}\n${ticks}`);
  }
  const { plain, markdown } = inline(element.tag === "img" || element.tag === "svg" ? [element] : element.children);
  return { element, plain, markdown: /^h[1-6]$/.test(element.tag) && markdown ? `**${markdown}**` : markdown };
}

/** Nearest earlier caption that does not itself wrap a control. */
function precedingCaption(element: Element): Element | undefined {
  for (let node = element; node.parent; node = node.parent) {
    const siblings = node.parent.children;
    for (let index = siblings.indexOf(node) - 1; index >= 0; index--) {
      const sibling = siblings[index]!;
      if (typeof sibling === "string" || !CAPTION_TAGS.has(sibling.tag) || hasControl(sibling)) continue;
      if (textContent(sibling)) return sibling;
    }
  }
}

interface Control {
  element: Element;
  kind: "radio" | "checkbox" | "select" | "number" | "text";
}

/** A field to be: its controls (or its card), and the text that stands before it. */
interface Slot {
  name: string;
  controls: Control[];
  before: Piece[];
  card?: Element;
}

export function parseAskForm(html: string): AskForm {
  const root = parseHtml(html);
  const labelsById = new Map<string, Element>();
  walk(root, (element) => {
    if (element.tag === "label" && element.attrs.for) labelsById.set(element.attrs.for, element);
  });

  const form: AskForm = { fields: [], checkboxValues: new Map(), hidden: {} };
  const slots: Slot[] = [];
  const named = new Map<string, Slot>();
  /** The text read since the last field began. */
  const pending: Piece[] = [];
  let latest: Slot | undefined;

  const control = (element: Element): void => {
    const name = element.attrs.name;
    if (!name) return;
    const type = element.tag === "input" ? (element.attrs.type ?? "text").toLowerCase() : element.tag;
    if (type === "submit" || type === "button" || type === "reset" || type === "image") return;
    if (type === "hidden") {
      form.hidden[name] = element.attrs.value ?? "";
      return;
    }
    const kind: Control["kind"] =
      type === "radio" || type === "checkbox" || type === "select"
        ? type
        : type === "number" || type === "range"
          ? "number"
          : "text";
    let slot = named.get(name);
    if (!slot) {
      slot = latest = { name, controls: [], before: pending.splice(0) };
      named.set(name, slot);
      slots.push(slot);
    } else if (slot === latest) slot.before.push(...pending.splice(0));
    slot.controls.push({ element, kind });
  };

  /** Reads `element`'s content in order, into fields and the text between them. */
  const read = (element: Element): void => {
    let run: (Element | string)[] = [];
    const flush = () => {
      const piece = inline(run);
      run = [];
      if (piece.plain) pending.push(piece);
    };
    for (const child of element.children) {
      if (typeof child === "string" || (INLINE_TAGS.has(child.tag) && !hasControl(child))) {
        run.push(child);
        continue;
      }
      flush();
      if (SKIPPED_TAGS.has(child.tag)) continue;
      if (CONTROL_TAGS.has(child.tag)) control(child);
      else if (child.tag === "card" && child.attrs.name) {
        read(child);
        latest = { name: child.attrs.name, controls: [], before: pending.splice(0), card: child };
        slots.push(latest);
      } else if (child.tag === "label" && hasControl(child)) {
        walk(child, (inner) => {
          if (CONTROL_TAGS.has(inner.tag)) control(inner);
        });
      } else if (CONTAINER_TAGS.has(child.tag) || hasControl(child)) read(child);
      else pending.push(block(child));
    }
    flush();
  };
  read(root);

  const optionLabel = (element: Element): string => {
    const wrapping = ancestor(element, "label");
    const labelled = element.attrs.id ? labelsById.get(element.attrs.id) : undefined;
    return (wrapping && textContent(wrapping)) || (labelled && textContent(labelled)) || element.attrs.value || "on";
  };

  /** Titles the field and gives it every piece of text that belongs to it. */
  const describe = (field: FormField, slot: Slot, source: Element | undefined): void => {
    const question = source && block(source);
    const title = (question?.plain ?? "").replace(/\\?\n/g, " ");
    if (title) field.title = title;
    const parts = slot.card ? [...slot.before] : slot.before.filter((piece) => piece.element !== source);
    if (question && !slot.card) parts.push(question);
    if (slot === latest) parts.push(...pending);
    const written = parts.filter((piece) => piece.plain);
    if (!written.length) return;
    // One line is drawn as it is; anything longer is drawn as markdown.
    const only = written.length === 1 && !written[0]!.plain.includes("\n") ? written[0] : undefined;
    field.description = only ? only.plain : written.map((piece) => piece.markdown).join("\n\n");
  };

  for (const slot of slots) {
    if (slot.card) {
      let caption: Element | undefined;
      walk(slot.card, (child) => {
        if (!caption && CAPTION_TAGS.has(child.tag)) caption = child;
      });
      const field: FormField = { key: slot.name, type: "boolean", title: slot.name };
      describe(field, slot, caption ?? slot.card);
      form.fields.push(field);
      continue;
    }
    const { name, controls: group } = slot;
    const { element, kind } = group[0]!;
    const isChoiceGroup = kind === "radio" || (kind === "checkbox" && group.length > 1);
    const fieldset = ancestor(element, "fieldset");
    const legend = fieldset?.children.find((child): child is Element => typeof child !== "string" && child.tag === "legend");
    const captions = isChoiceGroup
      ? [legend]
      : [ancestor(element, "label"), element.attrs.id ? labelsById.get(element.attrs.id) : undefined, legend];
    const source = captions.find((caption): caption is Element => !!caption && textContent(caption) !== "") ?? precedingCaption(element);
    const field: FormField = { key: name, type: "string", title: name };
    describe(field, slot, source);
    if (group.some((control) => "required" in control.element.attrs)) field.required = true;

    if (kind === "radio" || (kind === "checkbox" && group.length > 1)) {
      field.options = group.map((control) => ({
        value: control.element.attrs.value ?? "on",
        label: optionLabel(control.element),
      }));
      field.custom = !field.options.some((option) => option.label.toLowerCase() === "other");
      const checked = group.filter((control) => "checked" in control.element.attrs);
      if (kind === "checkbox") {
        field.type = "multiselect";
        if (checked.length) field.default = checked.map((control) => control.element.attrs.value ?? "on");
      } else if (checked.length) field.default = checked[0]!.element.attrs.value ?? "on";
    } else if (kind === "checkbox") {
      field.type = "boolean";
      form.checkboxValues.set(name, element.attrs.value ?? "on");
      if ("checked" in element.attrs) field.default = true;
    } else if (kind === "select") {
      const options: FormOption[] = [];
      const selected: string[] = [];
      walk(element, (child) => {
        if (child.tag !== "option") return;
        const label = textContent(child);
        const value = child.attrs.value ?? label;
        options.push({ value, label: label || value });
        if ("selected" in child.attrs) selected.push(value);
      });
      field.options = options;
      field.custom = false;
      if ("multiple" in element.attrs) {
        field.type = "multiselect";
        if (selected.length) field.default = selected;
      } else if (selected.length) field.default = selected[0]!;
    } else if (kind === "number") {
      field.type = "number";
      const { min, max, value } = element.attrs;
      if (min) field.minimum = Number(min);
      if (max) field.maximum = Number(max);
      if (value) field.default = Number(value);
    } else {
      if (element.attrs.placeholder) field.placeholder = element.attrs.placeholder;
      const value =
        element.tag === "textarea"
          ? element.children.filter((child) => typeof child === "string").join("")
          : element.attrs.value;
      if (value) field.default = value;
    }
    form.fields.push(field);
  }
  return form;
}

/** `extension_ui_response.data` for the answers the UI submitted. */
export function toFormData(form: AskForm, answer: FormAnswer): Record<string, string | number | boolean | string[]> {
  const data: Record<string, string | number | boolean | string[]> = { ...form.hidden };
  for (const field of form.fields) {
    const value = answer[field.key];
    if (value === undefined) continue;
    const checkboxValue = form.checkboxValues.get(field.key);
    if (checkboxValue === undefined) data[field.key] = value;
    else if (value === true) data[field.key] = checkboxValue;
  }
  return data;
}

/** The `question` tool card's input. */
export function toQuestions(form: AskForm): Question[] {
  return form.fields.map((field) => {
    const question: Question = {
      question: field.title ?? field.key,
      header: field.title ?? field.key,
      options:
        field.options?.map((option) => ({ label: option.label })) ??
        (field.type === "boolean" ? [{ label: "Yes" }, { label: "No" }] : []),
    };
    if (field.type === "multiselect") question.multiple = true;
    return question;
  });
}

/** Per-question chosen labels from the `ask` result's `details.answers`. */
export function toQuestionAnswers(form: AskForm, answers: { name?: string; answer?: unknown }[]): string[][] {
  return form.fields.map((field) => {
    const answer = answers.find((item) => item.name === field.key)?.answer;
    if (answer === undefined || answer === null || answer === "") return [];
    return (Array.isArray(answer) ? answer : [answer]).map((value) => {
      if (typeof value === "boolean") return value ? "Yes" : "No";
      return field.options?.find((option) => option.value === String(value))?.label ?? String(value);
    });
  });
}
