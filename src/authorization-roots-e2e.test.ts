import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { authorizationRootId } from "./authorization-roots.js";
import { AuditEventStore } from "./audit-events.js";
import { loadConfig } from "./config.js";
import { internalConfigReloadToken, internalGrantRootExpansionToken } from "./internal-auth.js";
import { DEVSPACE_CAPABILITY_SCOPES } from "./oauth-scopes.js";
import { SqliteOAuthClientsStore, SqliteOAuthStore } from "./oauth-store.js";
import { ProjectExecutionStore } from "./project-execution-store.js";
import { createServer } from "./server.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";

const execFileAsync = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "devspace-authorization-roots-e2e-"));
const rootA = join(root, "authorized-root");
const rootB = join(rootA, "ungranted-root");
const stateDir = join(root, "state");
const ownerToken = "authorization-roots-owner-token-long-enough";
const publicBaseUrl = "http://127.0.0.1:7676";
const accessToken = "authorization-root-token";

await Promise.all([
  mkdir(rootA, { recursive: true }),
  mkdir(rootB, { recursive: true }),
]);
await Promise.all([
  writeFile(join(rootA, "payload.txt"), "authorized\n"),
  writeFile(join(rootB, "payload.txt"), "ungranted\n"),
]);
await execFileAsync("git", ["init", "-q"], { cwd: rootA });
await execFileAsync("git", ["add", "."], { cwd: rootA });
await execFileAsync(
  "git",
  [
    "-c", "user.name=DevSpace Test",
    "-c", "user.email=devspace@example.invalid",
    "-c", "commit.gpgsign=false",
    "commit", "-qm", "fixture",
  ],
  { cwd: rootA },
);

const fixtureEnv = {
  DEVSPACE_CONFIG_DIR: join(root, "config"),
  DEVSPACE_STATE_DIR: stateDir,
  DEVSPACE_ALLOWED_ROOTS: `${rootA},${rootB}`,
  DEVSPACE_ALLOWED_HOSTS: "*",
  DEVSPACE_PUBLIC_BASE_URL: publicBaseUrl,
  DEVSPACE_OAUTH_OWNER_TOKEN: ownerToken,
  DEVSPACE_OAUTH_SCOPES: DEVSPACE_CAPABILITY_SCOPES.join(","),
  DEVSPACE_WIDGETS: "full",
  DEVSPACE_SKILLS: "0",
  DEVSPACE_LOG_LEVEL: "silent",
  PORT: "1",
};
const config = loadConfig(fixtureEnv);

const seeded = seedGrant(accessToken, [rootA], "Owner");
const principal = seeded.principalId;
const workspaceStore = new SqliteWorkspaceStore(stateDir);
try {
  workspaceStore.createSession({
    id: "account-a-hidden-root-b",
    connectionPrincipalId: principal,
    alias: "hidden-root-b",
    root: rootB,
    writeAccess: "read_only",
  });
} finally {
  workspaceStore.close();
}

// Exercise the same config reload path as the CLI, with isolated test roots.
const previousEnv = process.env;
process.env = { ...previousEnv, ...fixtureEnv };
const running = createServer();
const httpServer = createHttpServer(running.app);
const controlServer = createHttpServer(running.controlApp);
const origin = await listen(httpServer);
const controlOrigin = await listen(controlServer);
const clients: Client[] = [];

try {
  const client = await connect("authorization-root", accessToken);
  const hostMeta = {
    "openai/subject": "authorization-root-subject",
    "openai/session": "authorization-root-session",
  };
  const initialList = await client.callTool({ name: "list_projects", arguments: {} });
  assertSucceeded(initialList);
  assert.equal(
    JSON.stringify(initialList.structuredContent).includes("hidden-root-b"),
    false,
  );
  const projectRef = onlyProjectRef(initialList);
  assert.equal(
    JSON.stringify(initialList.structuredContent).includes("ungranted-root"),
    false,
  );
  const selected = await client.callTool({
    name: "project_control",
    arguments: { action: "open", operationId: "authorization-root-execution" },
    _meta: hostMeta,
  });
  assertSucceeded(selected);
  assert.doesNotMatch(
    JSON.stringify(selected.structuredContent),
    /workspace|receipt|continuation|contextChanged|phase/iu,
  );
  const read = await client.callTool({
    name: "read_files",
    arguments: { files: [{ path: "payload.txt" }] },
    _meta: hostMeta,
  });
  assertSucceeded(read);
  assert.match(JSON.stringify(read.structuredContent), /authorized/u);
  const parentCommand = {
    name: "exec_command",
    arguments: {
      operationId: "parent-before-refresh",
      program: process.execPath,
      args: ["-e", "require('node:fs').appendFileSync('count.txt', '1')"],
    },
    _meta: hostMeta,
  };
  assertSucceeded(await client.callTool(parentCommand));
  assertSucceeded(await client.callTool(parentCommand));
  const ungrantedProjectRef = authorizationRootId(
    rootB,
    config.oauth.keys.authorizationRoot,
  );
  assert.notEqual(projectRef, ungrantedProjectRef);
  assertProjectDenied(await client.callTool({
    name: "project_control",
    arguments: {
      action: "open",
      projectRef: ungrantedProjectRef,
      operationId: "ungranted-root-execution",
    },
    _meta: hostMeta,
  }));

  const grantRootsHeaders = {
    "x-devspace-internal-token": internalGrantRootExpansionToken(
      config.oauth.keys.internalConfigReload,
    ),
  };
  const grantRootsSnapshot = await (await fetch(
    new URL("/internal/security/root-authorizations", controlOrigin),
    { headers: grantRootsHeaders },
  )).json() as {
    grants: Array<{ grantRef: string; authorizedRootIds: string[] }>;
  };
  assert.equal(grantRootsSnapshot.grants.length, 1);
  assert.deepEqual(grantRootsSnapshot.grants[0]?.authorizedRootIds, [projectRef]);
  const expandedResponse = await fetch(
    new URL("/internal/security/root-authorizations/expand", controlOrigin),
    {
      method: "POST",
      headers: { ...grantRootsHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        grantRef: grantRootsSnapshot.grants[0]?.grantRef,
        rootIds: [ungrantedProjectRef],
      }),
    },
  );
  assert.equal(expandedResponse.status, 200);
  const expanded = await expandedResponse.json() as {
    expansion: { changed: boolean; tokensPreserved: boolean; addedRootIds: string[] };
  };
  assert.equal(expanded.expansion.changed, true);
  assert.equal(expanded.expansion.tokensPreserved, true);
  assert.deepEqual(expanded.expansion.addedRootIds, [ungrantedProjectRef]);
  const auditStore = new AuditEventStore(stateDir);
  try {
    const [auditEvent] = auditStore.query({ event: "oauth_grant_roots_expanded" });
    assert.equal(auditEvent?.operationRef, grantRootsSnapshot.grants[0]?.grantRef);
    assert.deepEqual(auditEvent?.details, {
      tokensPreserved: true,
      added: 1,
      changed: true,
    });
  } finally {
    auditStore.close();
  }

  const hotList = await client.callTool({ name: "list_projects", arguments: {} });
  assertSucceeded(hotList);
  const hotProjects = (hotList.structuredContent as {
    projects?: Array<{ projectRef?: unknown }>;
  } | undefined)?.projects;
  assert.equal(hotProjects?.length, 2);
  assert.equal(
    hotProjects?.some((project) => project.projectRef === ungrantedProjectRef),
    true,
  );
  const childMeta = { ...hostMeta, "openai/session": "nested-project-session" };
  const hotSelected = await client.callTool({
    name: "project_control",
    arguments: {
      action: "open",
      projectRef: ungrantedProjectRef,
      operationId: "hot-expanded-root-execution",
    },
    _meta: childMeta,
  });
  assertSucceeded(hotSelected);
  const hotRead = await client.callTool({
    name: "read_files",
    arguments: { files: [{ path: "payload.txt" }] },
    _meta: childMeta,
  });
  assertSucceeded(hotRead);
  assert.match(JSON.stringify(hotRead.structuredContent), /ungranted/u);
  const command = await client.callTool({
    name: "exec_command",
    arguments: {
      operationId: "nested-root-command",
      program: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000)"],
      yieldTimeMs: 250,
    },
    _meta: childMeta,
  });
  assertSucceeded(command);
  assert.equal((command.structuredContent as { status: string }).status, "running");

  // Removing an explicit Project must retire its own execution, even if the
  // same files remain accessible from an independently authorized ancestor.
  const executions = new ProjectExecutionStore(stateDir);
  const sessions = new SqliteWorkspaceStore(stateDir);
  try {
    const child = executions.listOpen().find((item) => item.projectRef === ungrantedProjectRef);
    assert.ok(child?.workspaceId);
    const reload = await reloadRoots([rootA]);
    assert.equal(reload.removed, 1);
    assert.equal(reload.invalidatedWorkspaces, 1);
    assert.equal(reload.terminatedProcesses, 1);
    assert.deepEqual(executions.listOpen().map((item) => item.projectRef), [projectRef]);
    assert.equal(sessions.getSession(child.workspaceId, principal), undefined);
  } finally {
    sessions.close();
    executions.close();
  }
  const parentRead = await client.callTool({
    name: "read_files",
    arguments: { files: [{ path: "payload.txt" }] },
    _meta: hostMeta,
  });
  assertSucceeded(parentRead);
  assert.match(JSON.stringify(parentRead.structuredContent), /authorized/u);
  const retry = await client.callTool(parentCommand);
  assert.equal(retry.isError, true);
  const retryError = (retry.structuredContent as { error: Record<string, unknown> }).error;
  assert.equal(retryError.code, "operation_context_changed");
  assert.equal(retryError.safeToRetry, false);
  assert.equal(retryError.recovery, "verify_effects");
  assert.equal(await readFile(join(rootA, "count.txt"), "utf8"), "1");

  await writeFile(join(rootA, "AGENTS.md"), "Updated parent instructions\n");
  assert.equal((await reloadRoots([rootA, rootB])).added, 1);
  assert.equal((await reloadRoots([rootB, rootA])).changed, false);
  const gated = await client.callTool({
    name: "read_files",
    arguments: { files: [{ path: "payload.txt" }] },
    _meta: hostMeta,
  });
  assert.equal((gated.structuredContent as { error: { code: string } }).error.code, "root_instructions_required");
  const hydrated = await client.callTool({
    name: "project_control",
    arguments: { action: "hydrate" },
    _meta: hostMeta,
  });
  assertSucceeded(hydrated);
  assert.match(JSON.stringify(hydrated.structuredContent), /Updated parent instructions/u);
  const oldChild = await client.callTool({
    name: "read_files",
    arguments: { files: [{ path: "payload.txt" }] },
    _meta: childMeta,
  });
  assert.equal(oldChild.isError, true, "re-adding a root must not revive a retired execution");

  const tools = await client.listTools();
  const picker = tools.tools.find((tool) => tool.name === "list_projects");
  assert.deepEqual((picker?._meta?.ui as { visibility: string[] }).visibility, ["model", "app"]);
  const catalog = Array.from({ length: 101 }, (_, index) => join(root, `extra-${index}`));
  await Promise.all(catalog.map((path) => mkdir(path)));
  await reloadRoots([rootA, rootB, ...catalog]);
  seedGrant("page-token", catalog, "Catalog");
  const catalogClient = await connect("page-client", "page-token");
  const first = await catalogClient.callTool({ name: "list_projects", arguments: {} });
  assertSucceeded(first);
  const { projects, nextAfterProjectRef } = first.structuredContent as {
    projects: Array<{ projectRef: string }>;
    nextAfterProjectRef: string;
  };
  assert.equal(projects.length, 100);
  assert.equal(nextAfterProjectRef, projects.at(-1)?.projectRef);
  const second = await catalogClient.callTool({
    name: "list_projects",
    arguments: { afterProjectRef: nextAfterProjectRef },
  });
  assertSucceeded(second);
  const finalPage = second.structuredContent as { truncated: boolean; nextAfterProjectRef?: string };
  assert.equal(finalPage.truncated, false);
  assert.equal(finalPage.nextAfterProjectRef, undefined);
  const lastRef = onlyProjectRef(second);
  assert.ok(!projects.some((project) => project.projectRef === lastRef));
  const foreignPage = await client.callTool({
    name: "list_projects",
    arguments: { afterProjectRef: nextAfterProjectRef },
  });
  assert.equal(foreignPage.isError, true);
  assert.doesNotMatch(JSON.stringify(foreignPage), /extra-/u);
} finally {
  for (const client of clients.reverse()) await client.close().catch(() => undefined);
  await closeHttpServer(controlServer);
  await closeHttpServer(httpServer);
  await running.close();
  process.env = previousEnv;
  await rm(root, { recursive: true, force: true });
}

async function reloadRoots(roots: string[]) {
  process.env.DEVSPACE_ALLOWED_ROOTS = roots.join(",");
  const response = await fetch(new URL("/internal/config/reload-roots", controlOrigin), {
    method: "POST",
    headers: { "x-devspace-internal-token": internalConfigReloadToken(config.oauth.keys.internalConfigReload) },
  });
  assert.equal(response.status, 200);
  const { reload } = await response.json() as {
    reload: { changed: boolean; added: number; removed: number; invalidatedWorkspaces: number; terminatedProcesses: number };
  };
  return reload;
}

function seedGrant(
  accessToken: string,
  authorizedRoots: string[],
  clientName: string,
): { principalId: string; grantId: string; authorizationEpoch: number } {
  const store = new SqliteOAuthStore(stateDir);
  try {
    const client = new SqliteOAuthClientsStore(
      store,
      config.oauth.allowedRedirectHosts,
    ).registerClient({
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      client_name: clientName,
    });
    const grant = store.createAuthorizationGrant({
      clientId: client.client_id,
      scopes: [...DEVSPACE_CAPABILITY_SCOPES],
      allowedRootIds: authorizedRoots.map((path) => authorizationRootId(path, config.oauth.keys.authorizationRoot)),
    });
    const expiresAt = Math.floor(Date.now() / 1_000) + 3_600;
    const resource = new URL("/mcp", publicBaseUrl).href;
    store.saveTokenPair({
      accessTokenHash: hashToken(accessToken),
      accessToken: {
        grantId: grant.grantId,
        clientId: client.client_id,
        principalId: grant.principalId,
        authorizationEpoch: grant.authorizationEpoch,
        scopes: [...grant.grantedScopes],
        expiresAt,
        resource,
      },
      refreshTokenHash: hashToken(`${accessToken}-refresh`),
      refreshToken: {
        grantId: grant.grantId,
        clientId: client.client_id,
        principalId: grant.principalId,
        authorizationEpoch: grant.authorizationEpoch,
        scopes: [...grant.grantedScopes],
        expiresAt,
        resource,
      },
    });
    return {
      principalId: grant.principalId,
      grantId: grant.grantId,
      authorizationEpoch: grant.authorizationEpoch,
    };
  } finally {
    store.close();
  }
}

async function connect(name: string, accessToken: string): Promise<Client> {
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  }));
  clients.push(client);
  return client;
}

function onlyProjectRef(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const projects = (result.structuredContent as {
    projects?: Array<{ projectRef?: unknown }>;
  } | undefined)?.projects;
  assert.equal(projects?.length, 1);
  assert.equal(typeof projects?.[0]?.projectRef, "string");
  return String(projects?.[0]?.projectRef);
}

function assertSucceeded(result: Awaited<ReturnType<Client["callTool"]>>): void {
  assert.notEqual(
    result.isError,
    true,
    JSON.stringify({ content: result.content, structuredContent: result.structuredContent }),
  );
}

function assertProjectDenied(result: Awaited<ReturnType<Client["callTool"]>>): void {
  assert.equal(result.isError, true, JSON.stringify(result.content));
  const code = (result.structuredContent as {
    error?: { code?: unknown };
  } | undefined)?.error?.code;
  assert.equal(code, "project_not_authorized");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

function listen(server: HttpServer): Promise<URL> {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      resolveListen(new URL(`http://127.0.0.1:${address.port}`));
    });
  });
}

function closeHttpServer(server: HttpServer): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
}
