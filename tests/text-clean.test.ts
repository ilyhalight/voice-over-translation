import { describe, expect, test } from "vitest";
import { cleanText } from "../src/utils/text.ts";

describe("cleanText", () => {
  test("removes Bitcoin and TON addresses", () => {
    expect(
      cleanText(
        "Donate",
        "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq 0:3333333333333333333333333333333333333333333333333333333333333333",
      ),
    ).toBe("Donate");
  });

  test("removes Nano addresses with either prefix", () => {
    expect(
      cleanText(
        "Support the channel",
        "XNO: nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3 xrb_1111111111111111111111111111111111111111111111111111hifc8npp",
      ),
    ).toBe("Support the channel XNO");
  });

  test("keeps the word nano in normal text", () => {
    expect(cleanText("Nano banana review")).toBe("Nano banana review");
  });
});
