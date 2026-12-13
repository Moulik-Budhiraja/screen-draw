import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { previewURL } from "../src/preview.ts";

test("Markdown previews preserve the complete path of imported images", () => {
  for (const file of ["/Design#1/Screenshot.png", "/Screen Utils/截图 (50% done)? #2.png", "/a%23b/c).png"]) {
    const src = previewURL(file);
    assert.doesNotMatch(src, /[\s()?#]/);
    assert.equal(fileURLToPath(src), file);
  }
});
