import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { grantAccess, projectAccess } from "./project_access.ts";

// deno-lint-ignore no-explicit-any
function db(rpc: any, grant: any = null): any {
  const query = { select: () => query, eq: () => query, maybeSingle: () => Promise.resolve({ data: grant, error: null }) };
  return { rpc: () => Promise.resolve(rpc), from: () => query };
}

Deno.test("a viewer sees but can't edit; owner and editor can", async () => {
  for (const [permission, canEdit] of [["owner", true], ["edit", true], ["view", false]]) {
    const got = await projectAccess(db({ data: [{ owner_id: "o", permission }], error: null }), "p", "u");
    assertEquals(got, { ownerId: "o", projectId: "p", canEdit: canEdit as boolean });
  }
});

Deno.test("no permission, no such project and no such grant are all null", async () => {
  assertEquals(await projectAccess(db({ data: [{ owner_id: "o", permission: null }], error: null }), "p", "u"), null);
  assertEquals(await projectAccess(db({ data: [], error: null }), "p", "u"), null);
  assertEquals(await grantAccess(db({ data: [{ owner_id: "o", permission: "owner" }], error: null }), "g", "u"), null);
});

Deno.test("a failed check is an error, never access", async () => {
  await assertRejects(() => projectAccess(db({ data: null, error: new Error("down") }), "p", "u"));
});
