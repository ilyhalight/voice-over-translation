export type FakeNode = {
  getAttribute: (name: string) => string | null;
  parentElement: FakeNode | null;
};

export function createElement(
  attributes: Record<string, string> = {},
  parentElement: FakeNode | null = null,
): FakeNode {
  return {
    getAttribute: (name) => attributes[name] ?? null,
    parentElement,
  };
}
