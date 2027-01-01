import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const registryPath = path.join(
  repoRoot,
  "node_modules/.pnpm/node_modules/expo-modules-core/android/src/main/java/expo/modules/kotlin/sharedobjects/SharedObjectRegistry.kt",
);

function extractKotlinFunction(source, signature) {
  const signatureAt = source.indexOf(signature);
  if (signatureAt === -1) return null;
  const bodyStart = source.indexOf("{", signatureAt + signature.length);
  if (bodyStart === -1) return null;
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(bodyStart + 1, index);
    }
  }
  return null;
}

test("installed SharedObjectRegistry locks its reads of the shared object map", () => {
  const source = readFileSync(registryPath, "utf8");

  const toNativeObject = extractKotlinFunction(
    source,
    "internal fun toNativeObject(id: SharedObjectId): SharedObject",
  );
  assert.ok(toNativeObject, "SharedObjectRegistry.toNativeObject(id) was not found");
  assert.match(
    toNativeObject,
    /synchronized\s*\(\s*this\s*\)\s*\{\s*pairs\s*\[\s*id\.ensureWasNotRelease\(\)\s*\]\?\.first\s*\}/,
    "toNativeObject(id) must read pairs inside synchronized(this) (expo/expo#50939); reapply the expo-modules-core patch",
  );

  const toNativeObjectFromJs = extractKotlinFunction(
    source,
    "internal fun toNativeObjectOrNull(js: JavaScriptObject): SharedObject?",
  );
  assert.ok(toNativeObjectFromJs, "SharedObjectRegistry.toNativeObjectOrNull(js) was not found");
  assert.match(
    toNativeObjectFromJs,
    /synchronized\s*\(\s*this\s*\)\s*\{\s*pairs\s*\[\s*id\s*\]\?\.first\s*\}/,
    "toNativeObjectOrNull(js) must read pairs inside synchronized(this) (expo/expo#50939); reapply the expo-modules-core patch",
  );
});
