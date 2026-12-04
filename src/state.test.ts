import { expect, test } from "bun:test"
import { createHttpStore } from "./index"

test("state saved to an HTTP state service is there after the bridge restarts", async () => {
  let document: string | undefined
  using server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method === "PUT") {
        document = await request.text()
        return new Response(null, { status: 204 })
      }
      return document === undefined ? new Response("not found", { status: 404 }) : new Response(document)
    },
  })
  const url = new URL("/state", server.url).href
  const record = { dir: "/Users/me/Kanna/an", projectId: "project-1", name: "An", assignedBy: "admin-1", assignedAt: 1 }

  const first = await createHttpStore(url)
  await first.setUser("user-1", record)
  const restarted = await createHttpStore(url)

  expect(restarted.getUser("user-1")).toEqual(record)
})
