import assert from "node:assert/strict";
import test from "node:test";
import { embedOriginMismatch } from "../src/embedOrigin.ts";

test("a build embedded by another Command Center names both origins", () => {
  const message = embedOriginMismatch("http://localhost:5173", ["https://mainsequence-development.web.app"]);
  assert.match(message, /trusts Command Center at http:\/\/localhost:5173, but https:\/\/mainsequence-development\.web\.app opened it/);
  assert.match(message, /redeploy the site/);
});

test("the trusted parent, an opaque parent or an unknown parent is no mismatch", () => {
  assert.equal(embedOriginMismatch("https://mainsequence-development.web.app", ["https://mainsequence-development.web.app"]), null);
  assert.equal(embedOriginMismatch("http://localhost:5173", ["null"]), null);
  assert.equal(embedOriginMismatch("http://localhost:5173", []), null);
  assert.equal(embedOriginMismatch("http://localhost:5173", undefined), null);
});
