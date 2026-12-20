import { type ComposedTreeNode, someComposedAncestor } from "./domTraversal";

export type AdMarkerElement = {
  getAttribute(name: string): string | null;
};

const AD_MARKER_ATTRS = ["class", "id", "title"] as const;
const AD_KEYWORDS = [
  "advertise",
  "advertisement",
  "promo",
  "sponsor",
  "banner",
  "commercial",
  "preroll",
  "midroll",
  "postroll",
  "ad-container",
  "sponsored",
] as const;
const AD_KEYWORD_PATTERN = new RegExp(
  AD_KEYWORDS.map((keyword) =>
    keyword.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`),
  ).join("|"),
);

// detect css custom props in tailwind classes, e.g. `pb-[max(0px,calc(var(--x-cookie-banner-clearance)))]`
const CSS_PAYLOAD_PATTERNS = [/\[[^\]]*\]/g, /\([^)]*\)/g] as const;

// without stripping these ad keyword detection would fail
// and mark the whole subtree as an ad
function stripCssPayload(value: string): string {
  return CSS_PAYLOAD_PATTERNS.reduce(
    (result, pattern) => result.replace(pattern, " "),
    value,
  );
}

function containsAdKeyword(value: string): boolean {
  return value.length > 0 && AD_KEYWORD_PATTERN.test(value);
}

export function isAdMarkerElement(element: AdMarkerElement): boolean {
  for (const attr of AD_MARKER_ATTRS) {
    const rawValue = element.getAttribute(attr);
    if (!rawValue) continue;

    const value = rawValue.toLowerCase();
    if (containsAdKeyword(attr === "class" ? stripCssPayload(value) : value)) {
      return true;
    }
  }

  return false;
}

export function isInsideAdMarker<T extends AdMarkerElement>(
  node: ComposedTreeNode<T> | null | undefined,
): boolean {
  return someComposedAncestor(node, (candidate) =>
    isAdMarkerElement(candidate),
  );
}
