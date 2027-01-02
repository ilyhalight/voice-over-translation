function getComposableParent(node: Node | null): Node | null {
  if (!node) return null;

  if (typeof ShadowRoot !== "undefined" && node instanceof ShadowRoot) {
    return node.host;
  }

  return node.parentNode ?? null;
}

export function getDeepActiveElement(
  root: Document | ShadowRoot = document,
): Element | null {
  let activeElement: Element | null = root.activeElement;

  while (activeElement instanceof HTMLElement && activeElement.shadowRoot) {
    const nestedActiveElement = activeElement.shadowRoot.activeElement;
    if (!nestedActiveElement) {
      break;
    }
    activeElement = nestedActiveElement;
  }

  return activeElement;
}

/**
 * Checks whether `target` is a descendant of `container` in the composed tree
 * (crossing ShadowRoot boundaries via hosts).
 */
export function containsCrossShadow(container: Node, target: Node): boolean {
  let node: Node | null = target;
  while (node) {
    if (node === container) return true;
    node = getComposableParent(node);
  }
  return false;
}

type CrossShadowTarget = Element | Document;

export function closestCrossShadow(
  element: CrossShadowTarget | null,
  selector: string,
): Element | null {
  if (!element || !selector) return null;
  const origin = element instanceof Document ? null : element;

  return walkCrossShadow(element, selector, origin);
}

function findMatchingDocumentElement(
  current: Document,
  selector: string,
  origin: Element | null,
): Element | null {
  if (!origin) {
    return current.querySelector(selector);
  }

  const matches = current.querySelectorAll(selector);
  for (const match of matches) {
    if (containsCrossShadow(match, origin)) {
      return match;
    }
  }

  return null;
}

function getNextCrossShadowTarget(current: Element): Element | Document | null {
  const root = current.getRootNode();
  if (root instanceof ShadowRoot) {
    return root.host;
  }
  if (root instanceof Document) {
    return root;
  }
  if (root !== current) {
    const parent = getComposableParent(root);
    if (parent && parent !== current && parent instanceof Element) {
      return parent;
    }
  }

  return null;
}

function walkCrossShadow(
  current: Element | Document | null,
  selector: string,
  origin: Element | null,
): Element | null {
  if (!current) return null;

  if (current instanceof Document) {
    return findMatchingDocumentElement(current, selector, origin);
  }

  const closest = current.closest(selector);
  if (closest) return closest;

  return walkCrossShadow(getNextCrossShadowTarget(current), selector, origin);
}

export function isInputElement(element: HTMLElement | null): boolean {
  const activeTag = element?.tagName?.toLowerCase?.() ?? "";
  return (
    ["input", "textarea"].includes(activeTag) ||
    Boolean(element?.isContentEditable)
  );
}

export function getHostElement(root: ShadowRoot | HTMLElement): HTMLElement {
  return root instanceof ShadowRoot ? (root.host as HTMLElement) : root;
}

export function findConnectedContainerBySelector(
  video: HTMLVideoElement,
  selector?: string,
): HTMLElement | null {
  if (!selector) {
    return null;
  }

  const matched = closestCrossShadow(video, selector);
  if (
    matched instanceof HTMLElement &&
    matched.isConnected &&
    containsCrossShadow(matched, video)
  ) {
    return matched;
  }

  return null;
}

/**
 * Runtime frame detection helper
 */
export const isIframe = () => globalThis.self !== globalThis.top;

export const isPiPAvailable = () => Boolean(document.pictureInPictureEnabled);
