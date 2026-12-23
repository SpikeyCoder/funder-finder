import { purge } from "./index.ts";

function assertEquals(actual: unknown, expected: unknown) {
  if (actual !== expected) throw new Error(`expected ${expected}, got ${actual}`);
}

const names = Array.from({ length: 250 }, (_, i) => `file-${i}`);

Deno.test("purge deletes every expired upload, 100 at a time", async () => {
  const sizes: number[] = [];
  const { deleted, left } = await purge(
    () => Promise.resolve(names),
    (batch) => {
      sizes.push(batch.length);
      return Promise.resolve(batch);
    },
  );
  assertEquals(sizes.join(), "100,100,50");
  assertEquals(deleted, 250);
  assertEquals(left.length, 0);
});

Deno.test("a stuck file or a failed batch doesn't stop the others", async () => {
  const { deleted, left } = await purge(
    () => Promise.resolve(names),
    (batch) =>
      batch.includes("file-100")
        ? Promise.reject(new Error("unavailable"))
        : Promise.resolve(batch.filter((name) => name !== "file-0")),
  );
  assertEquals(deleted, 149);
  assertEquals(left.length, 101);
  assertEquals(left[0], "file-0");
});
