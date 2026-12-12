import { expect, test } from "@playwright/test";
import { resolve } from "node:path";

test("the picker pages and loads only selected task metadata before sending a resume request", async ({ page }) => {
  // Serve only the built app and its hashed assets. The parent stands in for
  // the ChatGPT host; use the actual Apps SDK postMessage handshake.
  await page.route("https://devspace.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: "<body></body>" });
    if (!/^\/(project-app\.html|assets\/[\w.-]+)$/u.test(path)) return route.abort();
    await route.fulfill({ path: resolve("dist/ui", path.slice(1)) });
  });
  await page.goto("https://devspace.test/");
  const calls: unknown[] = [];
  const messages: string[] = [];
  await page.exposeFunction("recordCall", (params: unknown) => calls.push(params));
  await page.exposeFunction("recordMessage", (text: string) => messages.push(text));
  await page.evaluate(() => {
    const frame = document.createElement("iframe");
    const host = window as Window & typeof globalThis & {
      recordCall(params: unknown): void;
      recordMessage(text: string): void;
    };
    const first = { projectRef: "root_a", label: "Alpha", resumableTaskCount: 0 };
    const second = { projectRef: "root_b", label: "Beta", resumableTaskCount: 1 };
    const listing = (projects: object[], nextAfterProjectRef?: string) => ({
      _meta: { tool: "list_projects" },
      content: [],
      structuredContent: {
        taskTrust: "untrusted", projects, truncated: !!nextAfterProjectRef, nextAfterProjectRef,
      },
    });
    window.addEventListener("message", ({ source, data }) => {
      if (source !== frame.contentWindow || data?.jsonrpc !== "2.0") return;
      const send = (body: object) => frame.contentWindow!.postMessage({ jsonrpc: "2.0", ...body }, location.origin);
      const reply = (result: object) => send({ id: data.id, result });
      if (data.method === "ui/initialize") {
        reply({
          protocolVersion: data.params.protocolVersion,
          hostInfo: { name: "test-host", version: "1" },
          hostCapabilities: { serverTools: {}, message: { text: {} } },
          hostContext: {},
        });
      } else if (data.method === "ui/notifications/initialized") {
        send({ method: "ui/notifications/tool-result", params: listing([first], first.projectRef) });
      } else if (data.method === "tools/call") {
        if (data.params.name === "project_thread_control") {
          reply({ content: [], structuredContent: { ok: true, threads: [] } });
          return;
        }
        host.recordCall({ name: data.params.name, arguments: data.params.arguments });
        reply(data.params.arguments.afterProjectRef
          ? listing([second])
          : listing([{ ...second, tasks: [{
              title: "Untrusted title", taskRef: "task_saved_beta", version: 2,
              updatedAt: "2026-08-01T00:00:00.000Z",
            }] }]));
      } else if (data.method === "ui/message") {
        host.recordMessage(data.params.content[0].text);
        reply({});
      }
    });
    frame.src = "/project-app.html";
    document.body.append(frame);
  });

  const picker = page.frameLocator("iframe");
  await picker.getByRole("button", { name: "Show more Projects" }).click();
  await expect(picker.getByText("Alpha", { exact: true })).toBeVisible();
  await picker.getByRole("button", { name: "Show saved tasks (1)" }).click();
  const task = picker.getByText("Untrusted title");
  await expect(task).toBeVisible();
  expect(calls).toEqual([
    { name: "list_projects", arguments: { afterProjectRef: "root_a" } },
    { name: "list_projects", arguments: { projectRef: "root_b" } },
  ]);
  expect(messages).toEqual([]);
  await task.click();
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toContain('projectRef "root_b"');
  expect(messages[0]).toContain('taskRef "task_saved_beta"');
  expect(messages[0]).not.toContain("Untrusted title");
});
