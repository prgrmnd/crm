import { createElement } from "react";

export const BLOCKED_HTML_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "base",
  "meta",
]);

export const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "action",
  "formaction",
]);

const ATTRIBUTE_MAP: Record<string, string> = {
  class: "className",
  for: "htmlFor",
  tabindex: "tabIndex",
  maxlength: "maxLength",
  minlength: "minLength",
  autocomplete: "autoComplete",
  inputmode: "inputMode",
  readonly: "readOnly",
  colspan: "colSpan",
  rowspan: "rowSpan",
  viewbox: "viewBox",
  "stroke-width": "strokeWidth",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
};

const BOOLEAN_ATTRIBUTES = new Set([
  "disabled",
  "hidden",
  "required",
  "multiple",
  "readOnly",
  "autoFocus",
]);

const EVENT_NAMES: Record<string, string> = {
  click: "onClick",
  input: "onInput",
  change: "onChange",
  submit: "onSubmit",
  dragstart: "onDragStart",
  dragover: "onDragOver",
  dragleave: "onDragLeave",
  drop: "onDrop",
  pointerdown: "onPointerDown",
  keydown: "onKeyDown",
  blur: "onBlur",
};

const VOID_TAGS = new Set([
  "input",
  "img",
  "br",
  "hr",
  "meta",
  "link",
  "area",
  "base",
  "embed",
  "source",
  "track",
  "wbr",
]);

/**
 * Blocks dangerous URL schemes (`javascript:`, `vbscript:`, `data:text/html`)
 * in rendered HTML attributes as a defense-in-depth layer against DOM XSS.
 */
export function isUnsafeUrlAttribute(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.replace(/[\u0000-\u001f\s]+/g, "").toLowerCase();
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:text/html")
  );
}

export function isBlockedHtmlTag(tag: unknown): boolean {
  if (!tag) return true;
  return BLOCKED_HTML_TAGS.has(String(tag).toLowerCase());
}

export function styleObject(css: string): Record<string, string> {
  return Object.fromEntries(
    css
      .split(";")
      .filter(Boolean)
      .map((part: string) => {
        const colon = part.indexOf(":");
        const key = part.slice(0, colon).trim();
        return [
          key.startsWith("--")
            ? key
            : key.replace(/-([a-z])/g, (_: string, c: string) => c.toUpperCase()),
          part.slice(colon + 1).trim(),
        ];
      }),
  );
}

export function createViewNodeElement(
  node: any,
  model: any,
  ref: (element: any) => void,
  ChildComponent: any,
) {
  if (node.raw.type === "text") return node.raw.data;
  if (isBlockedHtmlTag(node.tag)) return null;

  const props: Record<string, any> = { ref };
  for (const [name, value] of Object.entries(
    (node.attributes || {}) as Record<string, any>,
  )) {
    const lowered = name.toLowerCase();
    if (["value", "checked", "selected", "open"].includes(lowered)) continue;
    // Defense-in-depth: never forward raw HTML inline event handlers or unsafe URL schemes.
    if (lowered.startsWith("on") || lowered === "dangerouslysetinnerhtml") continue;
    if (URL_ATTRIBUTES.has(lowered) && isUnsafeUrlAttribute(value)) continue;
    const property = ATTRIBUTE_MAP[name] || name;
    props[property] =
      property === "style"
        ? styleObject(value)
        : BOOLEAN_ATTRIBUTES.has(property)
          ? true
          : value;
  }

  for (const [type, prop] of Object.entries(EVENT_NAMES)) {
    props[prop] = (event: any) => {
      // React owns event registration. Bubbling through the presentation state
      // preserves the original ordering of local handlers and action dispatch.
      event.stopPropagation();
      model.dispatch(node, type, event);
    };
  }
  props.onFocus = (event: any) => {
    if (event.target === event.currentTarget) model.view.activeElement = node;
  };
  if (node.tag === "dialog") {
    props.onCancel = (event: any) => {
      event.preventDefault();
      model.modal.close();
    };
  }
  if (["input", "select", "textarea"].includes(node.tag)) {
    if (node.type !== "file") props.value = node.value;
    if (["checkbox", "radio"].includes(node.type)) props.checked = node.checked;
    props.onChange ??= () => {};
  } else if (typeof node.getAttribute === "function" && node.getAttribute("value") !== null) {
    props.value = node.getAttribute("value");
  }

  const children =
    node.tag === "textarea"
      ? undefined
      : (node.children || []).map((child: any) =>
          createElement(ChildComponent, { key: child.key, node: child, model }),
        );

  if (VOID_TAGS.has(node.tag)) {
    return createElement(node.tag, props);
  }
  return createElement(node.tag, props, children);
}
