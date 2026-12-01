import test from "node:test";
import assert from "node:assert/strict";
import { assertImportedImageReady } from "./importImageReady.js";
test("temporary unavailable storage is retried before making a document visible", async () => {
  let calls = 0;
  const f = (async () =>
    ++calls < 3
      ? new Response("", { status: 404 })
      : new Response("", {
          status: 200,
          headers: { "content-type": "image/png" },
        })) as typeof fetch;
  await assertImportedImageReady(
    "https://own-storage.invalid/picture",
    f,
    async () => {},
  );
  assert.equal(calls, 3);
});
test("persistent missing image is a critical import error, not a successful commit", async () => {
  await assert.rejects(
    assertImportedImageReady(
      "https://own-storage.invalid/picture",
      (async () => new Response("", { status: 404 })) as typeof fetch,
      async () => {},
    ),
    { code: "MANUSCRIPT_IMPORT_IMAGE_UNAVAILABLE", statusCode: 503 },
  );
});
