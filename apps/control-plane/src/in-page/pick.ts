/**
 * Runs in an app's page inside the preview, and tells the web app what is where, so that a person
 * can comment on an element. The preview gate sends this file's text, so nothing may import it, and
 * it may import only types.
 *
 * It shares the page with the app, which an agent wrote. So it must hold nothing that the page may
 * not have, and the web app trusts none of its answers.
 */
import type { PickRequest, RawPickAnswer, RawPicked } from "@artisan/core";

/** As much of what React keeps about an element in development as is used here. */
interface Fiber {
  _debugOwner?: Fiber | null;
  /** Where the element was created. */
  _debugStack?: { stack?: string } | null;
  type?: unknown;
  /** Only for a component that ran on a server. */
  name?: string;
}
interface Place {
  url: string;
  line: number;
  column: number;
}

/** How long to wait for the source of a file, before answering without it. */
const SOURCE_MS = 2000;
const FIELDS = "input, textarea, select";
/** What a person may want to point at with the keyboard, apart from anything with text of its own. */
const CHOICES = "a, button, input, select, textarea, img, svg, video, canvas, [role], [tabindex]";

let current: Element | null = null;

window.addEventListener("message", ({ data, source, origin }: MessageEvent<PickRequest>) => {
  // The gate lets only the web app show this page in a frame, apart from the app itself.
  if (source !== window.parent || window.parent === window) return;
  if (data.type === "artisan-scroll") {
    // At once, because an app's own smooth scrolling would start over at each turn of the wheel.
    scrollerFor(data).scrollBy({ left: data.byX, top: data.byY, behavior: "instant" });
    return;
  }
  // The `type` of anything that the app itself sends could be something else.
  if ((data.type as string) !== "artisan-pick") return;
  const { at, id, withFile } = data;
  if (at !== "same") current = "step" in at ? step(at.step) : elementAt(at.x, at.y);
  // An edit can take the element away.
  if (!current?.isConnected) current = null;
  void (current ? describe(current, withFile) : Promise.resolve(null)).then((found) => {
    const answer: RawPickAnswer = { type: "artisan-picked", id, found };
    window.parent.postMessage(answer, origin);
  });
});

async function describe(element: Element, withFile: boolean): Promise<RawPicked> {
  const { x, y, width, height } = element.getBoundingClientRect();
  const { component, place } = originOf(element);
  const file = withFile && place ? await fileOf(place).catch(() => ({})) : {};
  const words = wordsOf(element);
  return {
    box: { x, y, width, height },
    element: {
      tag: element.localName.slice(0, 100),
      page: short(location.pathname + location.search + location.hash, 1000),
      ...(words && { text: words }),
      ...(component && { component: short(component, 200) }),
      ...file,
    },
  };
}

function elementAt(x: number, y: number): Element | null {
  let found = document.elementFromPoint(x, y);
  for (;;) {
    const inside = found?.shadowRoot?.elementFromPoint(x, y);
    if (!inside || inside === found) return found && wholeOf(found);
    found = inside;
  }
}

/**
 * What a person means by a part of an image: all of it, or the button or link that it is the icon of.
 * The source of an icon is often shared by every button that has it.
 */
function wholeOf(element: Element): Element {
  let image: Element | null = null;
  for (let at = element.closest("svg"); at; at = at.parentElement?.closest("svg") ?? null)
    image = at;
  if (!image) return element;
  if (wordsOf(image)) return image;
  for (let at = parentOf(image); at; at = parentOf(at))
    if (at.matches("button, a, [role=button], [role=link]")) return at;
  return image;
}

/** Also leads out of a web component, to the element that it belongs to. */
function parentOf(element: Element): Element | null {
  const root = element.getRootNode();
  return element.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
}

/** Every element, in the order of the page, also those inside web components. */
function* elementsIn(parent: Element | ShadowRoot): Generator<Element> {
  for (const element of parent.children) {
    yield element;
    if (element.shadowRoot) yield* elementsIn(element.shadowRoot);
    yield* elementsIn(element);
  }
}

/** The next or the previous element, in the order of the page. */
function step(by: 1 | -1): Element | null {
  const all = [...elementsIn(document.body)].filter(
    (element) =>
      element === current ||
      ((element.matches(CHOICES) || hasOwnText(element)) &&
        wholeOf(element) === element &&
        element.checkVisibility({ visibilityProperty: true }) &&
        element.getBoundingClientRect().width > 0),
  );
  const at = current ? all.indexOf(current) : -1;
  const next = at < 0 ? all.at(by === 1 ? 0 : -1) : all[at + by];
  next?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  return next ?? current;
}

const hasOwnText = (element: Element) =>
  [...element.childNodes].some(
    (node) => node.nodeType === Node.TEXT_NODE && node.nodeValue?.trim() !== "",
  );

/** What the browser would scroll for this turn of the wheel. */
function scrollerFor({ x, y, byX, byY }: { x: number; y: number; byX: number; byY: number }) {
  // Browsers give the overflow of the body to the window, unless the root has one of its own.
  const isBodyFixed = getComputedStyle(document.documentElement).overflow === "visible";
  const isSideways = Math.abs(byX) > Math.abs(byY);
  for (let at = elementAt(x, y); at; at = parentOf(at)) {
    if (at === document.body && isBodyFixed) break;
    const { overflowX, overflowY, direction } = getComputedStyle(at);
    if (!/auto|scroll/.test(isSideways ? overflowX : overflowY)) continue;
    const range = isSideways ? at.scrollWidth - at.clientWidth : at.scrollHeight - at.clientHeight;
    // From right to left, it starts at 0 and goes down.
    const start = isSideways && direction === "rtl" ? -range : 0;
    const now = isSideways ? at.scrollLeft : at.scrollTop;
    const isForward = (isSideways ? byX : byY) > 0;
    // Places can be fractions of a pixel.
    if (isForward ? now < start + range - 1 : now > start + 1) return at;
  }
  return document.scrollingElement ?? document.documentElement;
}

/** What the element says to a person who looks at it. What they typed into it stays out. */
function wordsOf(element: Element): string {
  const isField = element.matches(FIELDS);
  const label = [
    element.getAttribute("aria-label"),
    labelsOf(element),
    // Nobody types what a button says.
    element.matches("[type=submit], [type=button], [type=reset]") && element.getAttribute("value"),
    ...["alt", "placeholder", "title"].map((name) => element.getAttribute(name)),
  ].find((words) => words && words.trim() !== "");
  const shown = element instanceof HTMLElement && !isField ? element.innerText.trim() : "";
  if (shown || label || isField) return short(shown || (label || "").trim(), 200);
  // A web component shows text that is in the page outside it.
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? wordsOf(root.host) : "";
}

/** The text of its labels, without that of a field inside them. */
function labelsOf(element: Element): string {
  const labels = [
    ...(element.ariaLabelledByElements ?? []),
    ...((element as Partial<HTMLInputElement>).labels ?? []),
  ];
  return labels
    .flatMap((label) => {
      const texts = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
      const words: string[] = [];
      while (texts.nextNode()) {
        const { parentElement, nodeValue } = texts.currentNode;
        if (!parentElement?.closest(FIELDS)) words.push(nodeValue ?? "");
      }
      return words;
    })
    .join(" ")
    .trim();
}

const short = (text: string, maxLength: number) =>
  text.replaceAll("\0", "").replace(/\s+/g, " ").slice(0, maxLength).toWellFormed();

/** The component that renders the element, and where it does so. */
function originOf(element: Element): { component?: string; place?: Place } {
  for (let at: Element | null = element; at; at = parentOf(at)) {
    const key = Object.keys(at).find((name) => name.startsWith("__reactFiber$"));
    if (key === undefined) continue;
    let fiber = (at as unknown as Record<string, Fiber | null | undefined>)[key];
    // What a library renders leads back to the app's own component that uses it.
    for (; fiber; fiber = fiber._debugOwner) {
      const place = placeIn(fiber._debugStack?.stack);
      if (!place) continue;
      const component = nameOf(fiber._debugOwner);
      return { place, ...(component !== undefined && { component }) };
    }
    return {};
  }
  return {};
}

function nameOf(owner: Fiber | null | undefined): string | undefined {
  let type = owner?.type;
  // `memo` and `forwardRef` each wrap the component.
  while (typeof type === "object" && type !== null) {
    const wrapper = type as { displayName?: string; type?: unknown; render?: unknown };
    if (wrapper.displayName) return wrapper.displayName;
    type = wrapper.type ?? wrapper.render;
  }
  if (typeof type !== "function") return owner?.name;
  return (type as { displayName?: string }).displayName ?? (type.name || undefined);
}

/** The first line of a stack that is in a file of the app's own. */
function placeIn(stack = ""): Place | undefined {
  for (const entry of stack.split("\n")) {
    const [, url = "", line, column] = /(https?:\/\/\S+?):(\d+):(\d+)\)?$/.exec(entry) ?? [];
    if (!url.startsWith(`${location.origin}/`) || url.includes("/node_modules/")) continue;
    return { url, line: Number(line), column: Number(column) };
  }
  return undefined;
}

/** Finds the file and line that a place in the compiled code came from. */
async function fileOf(place: Place): Promise<{ path?: string; line?: number }> {
  const response = await fetch(place.url, { signal: AbortSignal.timeout(SOURCE_MS) });
  const code = await response.text();
  // React's compilers put the path in each file, for a use that React 19 no longer has for it.
  const name = /\b_jsxFileName = ("(?:[^"\\\n]|\\.)*")/.exec(code)?.[1];
  if (name === undefined) return {};
  const path = JSON.parse(name) as string;
  const map = /\/\/# sourceMappingURL=data:application\/json;[^,\n]*base64,(\S+)\s*$/.exec(code);
  const line = map?.[1] === undefined ? undefined : lineIn(map[1], place);
  return { path, ...(line !== undefined && { line }) };
}

const DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Looks a place up in a source map, where each number counts on from the one before it. */
function lineIn(map: string, place: Place): number | undefined {
  const { mappings } = JSON.parse(atob(map)) as { mappings: string };
  let sourceLine = 0;
  let found: number | undefined;
  for (const [index, row] of mappings.split(";").slice(0, place.line).entries()) {
    let column = 0;
    for (const segment of row.split(",")) {
      const [byColumn = 0, , byLine] = numbersIn(segment);
      column += byColumn;
      if (byLine === undefined) continue;
      sourceLine += byLine;
      if (index === place.line - 1 && column < place.column) found = sourceLine + 1;
    }
  }
  return found;
}

/** Each digit holds five bits, lowest first, and a sixth that says whether more follow. */
function numbersIn(segment: string): number[] {
  const numbers: number[] = [];
  let value = 0;
  let shift = 0;
  for (const digit of segment) {
    const bits = DIGITS.indexOf(digit);
    value += (bits & 31) << shift;
    shift += 5;
    if (bits & 32) continue;
    // The lowest bit is the sign.
    numbers.push(value & 1 ? -(value >> 1) : value >> 1);
    value = 0;
    shift = 0;
  }
  return numbers;
}
