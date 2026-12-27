// Review equality is stricter than git patch-id. Cover binary changes, new and deleted paths,
// renames and missing newlines as well as text whose whitespace is significant.
import { expect, test } from "bun:test";
import { reviewPatchId } from "../../src/train/patch_id.ts";

const two = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 export const a = 1;
-export const b = 2;
+export const b = 3;
+export const c = 4;
 // end
diff --git a/src/b.ts b/src/b.ts
index 3333333..4444444 100644
--- a/src/b.ts
+++ b/src/b.ts
@@ -10,3 +10,3 @@ function f() {
   return 1;
-  // old
+  // new
 }
`;

/** The same change: the files the other way round, other line numbers, other blobs, other whitespace. */
const moved = `diff --git a/src/b.ts b/src/b.ts
index 5555555..6666666 100644
--- a/src/b.ts
+++ b/src/b.ts
@@ -40,3 +40,3 @@ function f() {
   return 1;
-  //   old
+  // new
 }
diff --git a/src/a.ts b/src/a.ts
index 7777777..8888888 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -7,3 +7,4 @@
 export const a = 1;
-export const b = 2;
+export const b = 3;
+export const c  =  4;
 // end
`;

const shapes = `diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..e69de29
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+one
+two
\\ No newline at end of file
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
index e69de29..0000000
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/old/name.ts b/new/name.ts
similarity index 90%
rename from old/name.ts
rename to new/name.ts
index 9999999..aaaaaaa 100644
--- a/old/name.ts
+++ b/new/name.ts
@@ -1 +1 @@
-x
+y
diff --git a/logo.png b/logo.png
index bbbbbbb..ccccccc 100644
Binary files a/logo.png and b/logo.png differ
diff --git a/last.ts b/last.ts
index ddddddd..eeeeeee 100644
--- a/last.ts
+++ b/last.ts
@@ -1,2 +1,2 @@
 keep
-drop
+add
`;

test("the review id covers the whole diff, including metadata and binary changes", () => {
  expect(reviewPatchId("")).toBeUndefined();
  for (const diff of [two, moved, shapes]) expect(reviewPatchId(diff)).toMatch(/^[0-9a-f]{64}$/);
  expect(reviewPatchId(shapes.replace("ccccccc", "abcdef0"))).not.toBe(reviewPatchId(shapes));
  expect(reviewPatchId(shapes.replace("rename to new", "rename to other"))).not.toBe(reviewPatchId(shapes));
});
