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

/** Nearest earlier caption that does not itself wrap a control. */
function precedingCaption(element: Element): string {
  for (let node = element; node.parent; node = node.parent) {
    const siblings = node.parent.children;
    for (let index = siblings.indexOf(node) - 1; index >= 0; index--) {
      const sibling = siblings[index]!;
      if (typeof sibling === "string" || !CAPTION_TAGS.has(sibling.tag) || hasControl(sibling)) continue;
      const text = textContent(sibling);
      if (text) return text;
    }
  }
  return "";
}

interface Control {
  element: Element;
  kind: "radio" | "checkbox" | "select" | "number" | "text";
}

export function parseAskForm(html: string): AskForm {
  const root = parseHtml(html);
  const labelsById = new Map<string, string>();
  walk(root, (element) => {
    if (element.tag === "label" && element.attrs.for) labelsById.set(element.attrs.for, textContent(element));
  });

  const form: AskForm = { fields: [], checkboxValues: new Map(), hidden: {} };
  const groups = new Map<string, Control[]>();
  const order: (string | FormField)[] = [];

  walk(root, (element) => {
    if (element.tag === "card" && element.attrs.name) {
      let caption: Element | undefined;
      walk(element, (child) => {
        if (!caption && CAPTION_TAGS.has(child.tag)) caption = child;
      });
      order.push({ key: element.attrs.name, type: "boolean", title: textContent(caption ?? element) });
      return;
    }
    if (!CONTROL_TAGS.has(element.tag)) return;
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
    let group = groups.get(name);
    if (!group) {
      group = [];
      groups.set(name, group);
      order.push(name);
    }
    group.push({ element, kind });
  });

  const optionLabel = (element: Element): string => {
    const wrapping = ancestor(element, "label");
    return (
      (wrapping && textContent(wrapping)) ||
      (element.attrs.id && labelsById.get(element.attrs.id)) ||
      element.attrs.value ||
      "on"
    );
  };

  for (const entry of order) {
    if (typeof entry !== "string") {
      form.fields.push(entry);
      continue;
    }
    const group = groups.get(entry)!;
    const { element, kind } = group[0]!;
    const isChoiceGroup = kind === "radio" || (kind === "checkbox" && group.length > 1);
    const fieldset = ancestor(element, "fieldset");
    const legend = fieldset?.children.find((child): child is Element => typeof child !== "string" && child.tag === "legend");
    const wrapping = isChoiceGroup ? null : ancestor(element, "label");
    const description =
      (legend && textContent(legend)) ||
      (wrapping && textContent(wrapping)) ||
      (!isChoiceGroup && element.attrs.id && labelsById.get(element.attrs.id)) ||
      precedingCaption(element);
    const field: FormField = { key: entry, type: "string", title: entry };
    if (description) field.description = description;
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
      form.checkboxValues.set(entry, element.attrs.value ?? "on");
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
      question: field.description ?? field.title ?? field.key,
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
