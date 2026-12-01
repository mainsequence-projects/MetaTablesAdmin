import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

// Run the real transport module in Node without requiring a browser or server.
const source = await readFile(new URL("../src/api.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
} }).outputText.replaceAll('"./apiContract"', JSON.stringify(new URL("../src/apiContract.ts", import.meta.url).href))
  .replaceAll('"./inFlightReads"', JSON.stringify(new URL("../src/inFlightReads.ts", import.meta.url).href))
  .replaceAll('"./updatePipeline"', JSON.stringify(new URL("../src/updatePipeline.ts", import.meta.url).href))
  .replaceAll('"./platformLogs"', JSON.stringify(new URL("../src/platformLogs.ts", import.meta.url).href))
  .replaceAll('"@dev-mainsequence/command-center-sdk/embed"', JSON.stringify(import.meta.resolve("@dev-mainsequence/command-center-sdk/embed")));
const { metaTablesApi: api, setHostedMetaTablesTransport: setTransport, onRuntimeChanged } = await import(
  `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
globalThis.window = { location: { origin: "http://localhost:19473" } };

function transport() {
  const calls = [];
  setTransport((path, init) => new Promise(resolve => calls.push({ path, init,
    respond: value => resolve(Response.json(value)),
  })));
  return calls;
}

test("registration sends the entered password separately from persistent configuration", async () => {
  const calls = transport();
  const configuration = { host: "db.test", database_name: "analytics", database_user: "reader", password_secret_uid: null };
  const pending = api.createSource({ display_name: "Analytics", class_type: "postgresql", configuration, password: "test-only-password" });
  await Promise.resolve();
  const body = JSON.parse(calls[0].init.body);
  assert.equal(calls[0].path, "/data-sources/");
  assert.equal(body.password, "test-only-password");
  assert.equal("password" in body.configuration, false);
  const source = { uid: "registered-source", configuration: { ...configuration, password_secret_uid: "stored-secret" } };
  calls[0].respond(source);
  assert.deepEqual(await pending, source);
});

test("DataSource queries bind the detail's UID and paginate through the governed SQL endpoint", async () => {
  const calls = transport();
  const pending = api.runSourceQuery("selected-source", "SELECT 1 AS value;", 25, 50);
  await Promise.resolve();
  assert.equal(calls[0].path, "/meta-tables/run-query/");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    data_source_uid: "selected-source", sql: "SELECT 1 AS value;",
    limits: { max_rows: 25, offset: 50, statement_timeout_ms: 15000 },
  });
  const result = { ok: true, results: [{ value: 1 }], row_count: 1, max_rows: 25, truncated: false, error: null };
  calls[0].respond(result);
  assert.deepEqual(await pending, result);
});

test("DataSource query transport preserves the API's database error", async () => {
  const message = "access to sqlite_master.name is prohibited";
  setTransport(async () => Response.json({ detail: {
    code: "compiled_sql_database_error", detail: message,
  } }, { status: 400 }));
  await assert.rejects(api.runSourceQuery("selected-source", "SELECT name FROM sqlite_master", 25),
    error => error.status === 400 && error.message === message);
});

test("discovery explains a missing saved credential instead of showing Conflict", async () => {
  setTransport(async () => Response.json({ detail: { code: "credential_not_found" } }, { status: 409 }));
  await assert.rejects(api.discoverSourceRelations("copied-source"),
    error => error.status === 409 && /saved credential is missing/.test(error.message)
      && /Edit the source/.test(error.message));
});

test("discovery preserves the credential store's recovery instructions", async () => {
  const message = "The credential reference is unavailable. Enter a replacement or explicitly import its existing SDK Secret.";
  setTransport(async () => Response.json({ detail: { code: "credential_not_found", detail: message } }, { status: 503 }));
  await assert.rejects(api.discoverSourceRelations("copied-source"),
    error => error.status === 503 && error.message === message);
});

test("the query builder's table picker filters metadata to the DataSource being viewed", async () => {
  const calls = transport();
  const pending = api.listTables({ data_source_uid: "selected-source", search: "prices", limit: 200, offset: 0 });
  await Promise.resolve();
  const url = new URL(calls[0].path, "http://localhost");
  assert.equal(url.searchParams.get("data_source_uid"), "selected-source");
  assert.equal(url.searchParams.get("q"), "prices");
  calls[0].respond({ count: 0, results: [] });
  await pending;
});

test("a new DataSource tests its draft settings through a separate probe without registration", async () => {
  const calls = transport();
  const draft = { display_name: "Analytics", class_type: "postgresql", password: "transient-test-value",
    configuration: { host: "database.example.test", database_name: "analytics", database_user: "reader", port: 5432 } };
  const pending = api.testSourceConnection(draft);
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/data-sources/test-connection/");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), draft);
  calls[0].respond({ ok: true, message: "Connection succeeded." });
  assert.equal((await pending).ok, true);
});

for (const status of [404, 405]) {
  test(`an unavailable draft connection endpoint (${status}) explains the API update needed`, async () => {
    setTransport(async () => Response.json({ detail: status === 405 ? "Method Not Allowed" : "Not Found" }, { status }));
    await assert.rejects(api.testSourceConnection({ display_name: "Preview", class_type: "postgresql", configuration: {} }),
      error => error.status === status && /Restart or update the API/.test(error.message));
  });
}

test("the Description tab requests the mounted table document endpoint", async () => {
  const calls = transport();
  const pending = api.tableDescription("daily-close");
  await Promise.resolve();
  assert.equal(calls[0].path, "/meta-tables/daily-close/search-document/");
  const document = { content: "# Overview\nDescription: Recorded daily closes" };
  calls[0].respond(document);
  assert.deepEqual(await pending, document);
});

test("deep search calls the ranked search route and keeps rank order and matched columns", async () => {
  const calls = transport();
  const pending = api.searchTables({ search: "bond prices", limit: 25, offset: 50, ordering: "physical_table_name",
    kind: "time_index", namespace_uid: "ns-1" }, false);
  await Promise.resolve();
  const url = new URL(calls[0].path, "http://localhost");
  assert.equal(url.pathname, "/meta-tables/search/");
  assert.equal(url.searchParams.get("q"), "bond prices");
  assert.equal(url.searchParams.get("time_indexed"), "true");
  assert.equal(url.searchParams.get("namespace_uid"), "ns-1");
  assert.equal(url.searchParams.has("offset") || url.searchParams.has("ordering"), false);
  calls[0].respond({ q: "bond prices", semantic: true, count: 2, results: [
    { table: { uid: "b", physical_table_name: "valmer_bonds", time_indexed: true }, score: 0.03, matched_columns: ["clean_price"] },
    { table: { uid: "a", physical_table_name: "fx_spot", time_indexed: true }, score: 0.01, matched_columns: [] },
  ] });
  const found = await pending;
  assert.equal(found.semantic, true);
  assert.deepEqual(found.items.map(item => [item.uid, item.kind, item.matched_columns]),
    [["b", "time_index", ["clean_price"]], ["a", "time_index", []]]);
  const timeIndex = transport();
  api.searchTables({ search: "rates" }, true);
  await Promise.resolve();
  assert.equal(new URL(timeIndex[0].path, "http://localhost").pathname, "/time-index-meta-tables/search/");
});

test("Timescale policies and jobs use the ADR 0015 routes", async () => {
  const calls = transport();
  const policies = api.timescalePolicies("daily close");
  await Promise.resolve();
  assert.equal(calls[0].path, "/meta-tables/daily%20close/timescale-policies/");
  assert.equal(calls[0].init.method, "GET");
  calls[0].respond({ table_uid: "daily close" });
  assert.deepEqual(await policies, { table_uid: "daily close" });

  const body = { compression: { after: "7 days", schedule_interval: null, initial_start: null, timezone: null },
    retention: { after: null, schedule_interval: null, initial_start: null, timezone: null } };
  const saved = api.saveTimescalePolicies("daily close", body);
  await Promise.resolve();
  assert.equal(calls[1].path, "/meta-tables/daily%20close/timescale-policies/");
  assert.equal(calls[1].init.method, "PUT");
  assert.deepEqual(JSON.parse(calls[1].init.body), body);
  calls[1].respond({ table_uid: "daily close", can_edit: true });
  assert.deepEqual(await saved, { table_uid: "daily close", can_edit: true });

  const jobs = api.timescaleJobs("timescale-source");
  await Promise.resolve();
  assert.equal(calls[2].path, "/data-sources/timescale-source/timescale-jobs/");
  calls[2].respond({ data_source_uid: "timescale-source", jobs: [] });
  assert.deepEqual(await jobs, { data_source_uid: "timescale-source", jobs: [] });
});

test("a rejected policy save explains the Timescale code", async () => {
  setTransport(async () => Response.json({ detail: "timescale_retention_not_after_compression" }, { status: 422 }));
  await assert.rejects(api.saveTimescalePolicies("daily-close", { compression: { after: "30 days" }, retention: { after: "7 days" } }),
    error => error.status === 422 && /longer than compression/.test(error.message));
});

test("the Admin shares concurrent runtime-context reads and re-fetches after completion", async () => {
  const calls = transport();
  const first = api.runtimeContext(), second = api.runtimeContext();
  await Promise.resolve();
  assert.equal(calls.length, 1);
  calls[0].respond({ runtime_instance_id: "worker-1" });
  assert.deepEqual(await first, await second);
  const fresh = api.runtimeContext();
  await Promise.resolve();
  assert.equal(calls.length, 2);
  calls[1].respond({ runtime_instance_id: "worker-1", bootstrap: { active: true } });
  assert.equal((await fresh).bootstrap.active, true);
});

test("reads after mutations cannot join a pending read of older state", async () => {
  const calls = transport();
  const old = api.sources("", 0);
  await Promise.resolve();
  const mutation = api.createSource({ display_name: "New", class_type: "postgresql", configuration: {} });
  const during = api.sources("", 0);
  await Promise.resolve();
  assert.equal(calls.length, 3);
  calls[1].respond({ uid: "new" });
  await mutation;
  const after = api.sources("", 0);
  await Promise.resolve();
  assert.equal(calls.length, 4);
  calls[0].respond({ results: [], count: 0 });
  calls[2].respond({ results: [], count: 0 });
  calls[3].respond({ results: [{ uid: "new" }], count: 1 });
  await Promise.all([old, during]);
  assert.equal((await after).count, 1);
});

test("transport changes isolate requests and ignore old runtime context responses", async () => {
  const oldCalls = transport();
  const old = api.runtimeContext();
  const newCalls = transport();
  const current = api.runtimeContext();
  await Promise.resolve();
  assert.equal(oldCalls.length, 1);
  assert.equal(newCalls.length, 1);
  newCalls[0].respond({ runtime_instance_id: "current" });
  await current;
  oldCalls[0].respond({ runtime_instance_id: "previous" });
  await old;
  const tables = api.sources("", 0);
  await Promise.resolve();
  assert.equal(newCalls[1].init.headers["X-MetaTables-Runtime-Instance"], "current");
  newCalls[1].respond({ count: 0, results: [] });
  await tables;
});

test("the schema graph request translates the public API payload before rendering", async () => {
  const calls = transport();
  const pending = api.tableGraph("daily-return", 2, true);
  await Promise.resolve();
  assert.equal(calls[0].path, "/meta-tables/daily-return/schema-graph?depth=2&include_incoming=true");
  calls[0].respond({
    root_uid: "daily-return", depth: 2, include_incoming: true,
    nodes: [
      { type: "meta_table", uid: "daily-return", physical_table_name: "daily_return", table_kind: "time_indexed", time_indexed: true },
      { type: "meta_table", uid: "instruments", physical_table_name: "instruments", table_kind: "relational", time_indexed: false },
    ],
    edges: [{ name: "fk_daily_return_symbol", source_uid: "daily-return", target_uid: "instruments", source_columns: ["symbol"], target_columns: ["symbol"], on_delete: "restrict", relationship_type: "meta_table_to_meta_table" }],
  });
  const graph = await pending;
  assert.deepEqual(graph.nodes, [
    { id: "daily-return", label: "daily_return", kind: "TimeIndexMetaTable" },
    { id: "instruments", label: "instruments", kind: "MetaTable" },
  ]);
  assert.deepEqual(graph.edges, [{ source: "daily-return", target: "instruments", label: "fk_daily_return_symbol", on_delete: "restrict" }]);
  const ids = new Set(graph.nodes.map(node => node.id));
  assert.equal(ids.size, 2);
  for (const edge of graph.edges) assert.ok(ids.has(edge.source) && ids.has(edge.target));
});

test("table updates use the published output-table filter and pipeline endpoint", async () => {
  const calls = transport();
  const updates = api.tableUpdates("daily-return", 25, undefined, 25);
  await Promise.resolve();
  assert.equal(calls[0].path, "/time-index-table-updates/?output_table__uid=daily-return&limit=25&offset=25");
  calls[0].respond({ count: 26, results: [{ uid: "producer", update_hash: "hash", output_table: { uid: "daily-return", physical_table_name: "daily_return" } }] });
  assert.equal((await updates).results[0].output_table_uid, "daily-return");
  const pending = api.tableUpdatePipeline("daily-return");
  await Promise.resolve();
  assert.equal(calls[1].path, "/meta-tables/daily-return/update-graph/");
  const graph = { root_id: "table:daily-return", nodes: [{ id: "table:daily-return", uid: "daily-return", label: "daily_return", kind: "time_index_table" }], edges: [] };
  calls[1].respond(graph);
  assert.deepEqual(await pending, graph);
});

test("the signed-in user comes from the API's admitted caller", async () => {
  const calls = transport();
  const pending = api.caller();
  await Promise.resolve();
  assert.equal(calls[0].path, "/caller/");
  const caller = { user_uid: "ada", name: "Ada", email: null, identity_type: "person", is_admin: false, teams: [], identified_by: "caller_assertion" };
  calls[0].respond(caller);
  assert.deepEqual(await pending, caller);
});

test("a namespace's access map asks for relationships only when they are shown", async () => {
  const calls = transport();
  const plain = api.namespaceAccessMap("prices", false);
  await Promise.resolve();
  assert.equal(calls[0].path, "/namespaces/prices/access-map/");
  calls[0].respond({ tables: [] });
  await plain;
  const related = api.namespaceAccessMap("prices", true);
  await Promise.resolve();
  assert.equal(calls[1].path, "/namespaces/prices/access-map/?relationships=true");
  calls[1].respond({ tables: [] });
  await related;
});

test("access reads and changes use the role routes of tables and namespaces", async () => {
  const calls = transport();
  const reads = [api.accessRoles(), api.access("table", "daily close"), api.myAccess("namespace", "prices"),
    api.explainAccess("table", "daily close", "tables.get_data", "bob"), api.explainAccess("namespace", "prices", "namespaces.get"),
    api.tableAccessHistory("daily close"), api.securityAccessHistory("namespace", "prices")];
  await Promise.resolve();
  assert.deepEqual(calls.map(call => [call.init.method, call.path]), [
    ["GET", "/access/roles/"], ["GET", "/meta-tables/daily%20close/access/"], ["GET", "/namespaces/prices/access/me/"],
    ["GET", "/meta-tables/daily%20close/access/explain/?action=tables.get_data&user_uid=bob"],
    ["GET", "/namespaces/prices/access/explain/?action=namespaces.get"],
    ["GET", "/meta-tables/daily%20close/access-history/"], ["GET", "/security/access-history/?kind=namespace&uid=prices"]]);
  calls.forEach(call => call.respond({}));
  await Promise.all(reads);
  const changes = { revision: "rev-1", grant: [{ principal_kind: "team", principal_uid: "research", role: "editor" }], revoke: [{ principal_kind: "user", principal_uid: "bob" }] };
  const saved = api.changeAccess("namespace", "prices", changes);
  await Promise.resolve();
  assert.deepEqual([calls[7].init.method, calls[7].path, JSON.parse(calls[7].init.body)], ["POST", "/namespaces/prices/access/changes/", changes]);
  calls[7].respond({ revision: "rev-2" });
  assert.deepEqual(await saved, { revision: "rev-2" });
});

test("adding and removing a table's namespaces is one request", async () => {
  const calls = transport();
  const saved = api.changeTableNamespaces("daily close", { add: ["research"], remove: ["old"] });
  await Promise.resolve();
  assert.deepEqual([calls[0].init.method, calls[0].path, JSON.parse(calls[0].init.body)],
    ["POST", "/meta-tables/daily%20close/namespaces/changes/", { add: ["research"], remove: ["old"] }]);
  const answer = { uid: "daily close", namespaces: [{ uid: "ns", name: "research", source: "manual" }], namespace_changes: { added: ["research"], removed: ["old"] } };
  calls[0].respond(answer);
  assert.deepEqual(await saved, answer);
});

test("creating a namespace keeps the owners a taken name reports", async () => {
  let sent;
  setTransport((path, init) => { sent = { path, init }; return Promise.resolve(Response.json({ detail: {
    code: "namespace_name_taken", namespace: "crm", owners: [{ principal_kind: "user", principal_uid: "ana" }] } }, { status: 409 })); });
  const error = await api.createNamespace({ name: "crm", description: null }).catch(cause => cause);
  assert.deepEqual([sent.init.method, sent.path, JSON.parse(sent.init.body)], ["POST", "/namespaces/", { name: "crm", description: null }]);
  assert.equal(error.status, 409);
  assert.match(error.message, /already exists/);
  assert.deepEqual(error.detail.owners, [{ principal_kind: "user", principal_uid: "ana" }]);
});

test("the ULM request retains column endpoints and identity needed by the schema explorer", async () => {
  const calls = transport();
  const pending = api.tableSchemaGraph("daily-return", 3, true);
  await Promise.resolve();
  assert.equal(calls[0].path, "/meta-tables/daily-return/schema-graph?depth=3&include_incoming=true");
  const payload = { root_uid: "daily-return", nodes: [{ uid: "daily-return", namespaces: ["market"] }, { uid: "asset" }],
    edges: [{ name: "return_asset", source_uid: "daily-return", target_uid: "asset", source_columns: ["symbol"], target_columns: ["symbol"], on_delete: "restrict" }] };
  calls[0].respond(payload);
  assert.deepEqual(await pending, payload);
});

test("an update's detail resolves the output table used by the shared pipeline endpoint", async () => {
  const calls = transport();
  const updateUid = "5082263d-b8c6-41df-b5c0-f454e2ac4d0e";
  const tableUid = "9f7f65f5-2938-493e-b488-6e87c41bebaf";
  const pendingUpdate = api.update(updateUid);
  await Promise.resolve();
  assert.equal(calls[0].path, `/time-index-table-updates/${updateUid}/`);
  calls[0].respond({ uid: updateUid, update_hash: "producer", output_table: { uid: tableUid } });
  const update = await pendingUpdate;
  assert.equal(update.output_table_uid, tableUid);

  const updateView = api.tableUpdatePipeline(update.output_table_uid);
  const tableView = api.tableUpdatePipeline(tableUid);
  await Promise.resolve();
  assert.equal(calls.length, 2, "both views share the pending pipeline request");
  assert.equal(calls[1].path, `/meta-tables/${tableUid}/update-graph/`);
  const graph = { root_id: `table:${tableUid}`, nodes: [
    { id: `table:${tableUid}`, uid: tableUid, label: "output", kind: "time_index_table" },
    { id: `update:${updateUid}`, uid: updateUid, label: "producer", kind: "update" },
  ], edges: [{ source: `update:${updateUid}`, target: `table:${tableUid}`, kind: "writes" }] };
  calls[1].respond(graph);
  assert.deepEqual(await updateView, graph);
  assert.deepEqual(await tableView, graph);
});

test("pipeline directions request distinct backend graphs rooted at the current update", async () => {
  const calls = transport();
  for (const [index, direction] of ["upstream", "downstream", "both"].entries()) {
    const pending = api.tableUpdatePipeline("output", undefined, { direction, updateUid: "producer" });
    await Promise.resolve();
    assert.equal(calls.length, index + 1);
    assert.equal(calls[index].path, `/meta-tables/output/update-graph/?direction=${direction}&update_uid=producer`);
    const graph = { root_id: "update:producer", nodes: [{ id: "update:producer", uid: "producer", label: "Producer", kind: "update" }], edges: [] };
    calls[index].respond(graph);
    assert.deepEqual(await pending, graph);
  }
});

test("the table Updates tab requests its backend page and maps producer details", async () => {
  const calls = transport();
  const uid = "bb3eccdc-5bab-4562-b922-4785a8293c28";
  const pending = api.tableUpdates(uid, 25, undefined, 25);
  await Promise.resolve();
  assert.equal(calls[0].path, `/time-index-table-updates/?output_table__uid=${uid}&limit=25&offset=25`);
  calls[0].respond({ count: 26, next: null, previous: "previous-page", results: [{
    uid: "producer", update_hash: "daily-return", output_table: { uid, identifier: "tutorial.daily_return" },
    build_configuration: { configuration_schema_version: 2 },
    update_details: { active_update_status: "E", error_on_last_update: true, last_update: "2026-09-29T12:00:00Z" },
  }] });
  const page = await pending;
  assert.equal(page.count, 26);
  assert.equal(page.previous, "previous-page");
  assert.equal(page.results[0].output_table_uid, uid);
  assert.equal(page.results[0].output_table_identifier, "tutorial.daily_return");
  assert.equal(page.results[0].status, "E");
  assert.equal(page.results[0].error_on_last_update, true);
  assert.equal(page.results[0].last_update, "2026-09-29T12:00:00Z");
});


test("ending a run as failed names the run, the failure and why", async () => {
  const calls = transport();
  const ended = api.endRunAsFailed("update uid", "run");
  await Promise.resolve();
  assert.equal(calls[0].path, "/time-index-table-updates/update%20uid/set-end-of-execution/");
  assert.equal(calls[0].init.method, "PATCH");
  assert.deepEqual(JSON.parse(calls[0].init.body), { table_update_run_uid: "run", error_on_update: true, reason: "process_stopped" });
  calls[0].respond({ metadata: { uid: "update uid" } });
  await ended;
});

test("run history and log cursors use the implemented MetaTables routes", async () => {
  const calls = transport();
  const history = api.updateRuns("update", 25);
  await Promise.resolve();
  assert.equal(calls[0].path, "/table-update-runs/?table_update_uid=update&limit=25&offset=25");
  calls[0].respond({ count: 1, results: [{ uid: "run", update_time_start: "2026-09-29T10:00:00Z", error_on_update: false }] });
  assert.equal((await history).results[0].result, "unfinished");
  const logs = api.updateLogs("update", { cursor: "opaque:50", level: "error" });
  await Promise.resolve();
  const url = new URL(calls[1].path, "https://example.test");
  assert.equal(url.pathname, "/time-index-table-updates/update/logs/");
  assert.equal(url.searchParams.get("cursor"), "opaque:50");
  assert.equal(url.searchParams.has("offset"), false);
  calls[1].respond({ rows: [], next_cursor: null, availability: "expired", truncated: false });
  assert.equal((await logs).availability, "expired");
});

test("selected Run detail preserves its own identity, timing and outcome independently of its invocation", async () => {
  const calls = transport();
  const pending = api.run("selected-attempt");
  await Promise.resolve();
  assert.equal(calls[0].path, "/table-update-runs/selected-attempt/");
  calls[0].respond({ uid: "selected-attempt", invocation_uid: "its-invocation", invocation_head: false, table_update_uid: "prices",
    update_time_start: "2026-10-01T09:08:52.880Z", update_time_end: "2026-10-01T09:08:53.532Z",
    error_on_update: false, outcome: "succeeded", execution_uid: "shared-execution" });
  const selected = await pending;
  assert.equal(selected.uid, "selected-attempt");
  assert.equal(selected.invocation_uid, "its-invocation");
  assert.equal(selected.invocation_head, false);
  assert.equal(selected.table_update_uid, "prices");
  assert.equal(selected.started_at, "2026-10-01T09:08:52.880Z");
  assert.equal(selected.ended_at, "2026-10-01T09:08:53.532Z");
  assert.equal(selected.duration_seconds, 0.652);
  assert.equal(selected.outcome, "succeeded");
  assert.equal(selected.result, "success");
});

test("Runs shows attempts without a graph: they belong to no invocation", async () => {
  const calls = transport();
  const history = api.listRuns({ limit: 25, offset: 0 });
  await Promise.resolve();
  const url = new URL(calls[0].path, "https://example.test");
  assert.equal(url.pathname, "/table-update-runs/");
  calls[0].respond({ count: 1, results: [{ uid: "older-attempt", invocation_uid: null,
    update_time_start: "2026-09-28T10:00:00Z", graph_availability: "unavailable" }] });
  const page = await history;
  assert.equal(page.count, 1);
  assert.equal(page.results[0].uid, "older-attempt");
  assert.equal(page.results[0].invocation_uid, null);
  assert.equal(page.results[0].invocation_head, false);
  assert.equal(page.results[0].graph_availability, "unavailable");
});

test("Runs lists invocations by head and reads one whole graph by invocation or by any of its runs", async () => {
  const calls = transport();
  const history = api.listInvocations({ head_update_uid: "producer", outcome: "failed", limit: 25, offset: 0 });
  await Promise.resolve();
  const url = new URL(calls[0].path, "https://example.test");
  assert.equal(url.pathname, "/update-invocations/");
  assert.equal(url.searchParams.get("head_update_uid"), "producer");
  assert.equal(url.searchParams.get("outcome"), "failed");
  calls[0].respond({ count: 1, results: [{ uid: "old-invocation", started_at: "2026-09-28T10:00:00Z", ended_at: "2026-09-28T10:00:03Z",
    duration_seconds: 3, outcome: "failed", head_count: 2, node_count: 3,
    heads: [{ update_uid: "producer", label: "Producer", state: "blocked", run_uid: null },
      { update_uid: "other", label: "Other", state: "succeeded", run_uid: "other-attempt" }] }] });
  const invocation = (await history).results[0];
  assert.equal(invocation.uid, "old-invocation");
  assert.deepEqual(invocation.heads.map(head => head.label), ["Producer", "Other"]);
  // A blocked head has no run: the invocation is opened by its own uid.
  assert.equal(invocation.heads[0].run_uid, null);
  const whole = api.invocationGraph(invocation.uid), fromRun = api.runGraph("other-attempt");
  await Promise.resolve();
  assert.equal(calls[1].path, "/update-invocations/old-invocation/graph/");
  assert.equal(calls[2].path, "/table-update-runs/other-attempt/graph/");
  const nodes = [{ id: "update:producer", uid: "producer", state: "blocked", run_uid: null },
    { id: "update:other", uid: "other", state: "succeeded", run_uid: "other-attempt" }];
  calls[1].respond({ invocation_uid: "old-invocation", run_uid: null, selected_node_id: null, head_ids: ["update:other", "update:producer"], nodes, edges: [] });
  calls[2].respond({ invocation_uid: "old-invocation", run_uid: "other-attempt", selected_node_id: "update:other", head_ids: ["update:other", "update:producer"], nodes, edges: [] });
  const [opened, selected] = [await whole, await fromRun];
  assert.deepEqual(opened.nodes, selected.nodes);
  assert.deepEqual(opened.head_ids, selected.head_ids);
  assert.equal(opened.selected_node_id, null);
  assert.equal(selected.selected_node_id, "update:other");
  const logs = api.invocationLogs("other-attempt", { cursor: "saved:50", level: "error" });
  await Promise.resolve();
  const logUrl = new URL(calls[3].path, "https://example.test");
  assert.equal(logUrl.pathname, "/table-update-runs/other-attempt/invocation-logs/");
  assert.equal(logUrl.searchParams.get("cursor"), "saved:50");
  calls[3].respond({ rows: [], availability: "expired", next_cursor: null, truncated: false });
  assert.equal((await logs).availability, "expired");
});

test("table run history includes dependency attempts and filters before pagination", async () => {
  const calls = transport();
  const history = api.tableRuns("daily-close", 25, undefined, 25);
  await Promise.resolve();
  const url = new URL(calls[0].path, "https://example.test");
  assert.equal(url.pathname, "/table-update-runs/");
  assert.equal(url.searchParams.get("output_table_uid"), "daily-close");
  assert.equal(url.searchParams.get("offset"), "25");
  calls[0].respond({ count: 26, results: [{ uid: "dependency-attempt", invocation_uid: "its-invocation", table_update_uid: "producer",
    update_time_start: "2026-09-29T10:00:00Z", update_time_end: "2026-09-29T10:00:02Z", error_on_update: false }] });
  const attempt = (await history).results[0];
  const pending = api.runGraph(attempt.uid);
  await Promise.resolve();
  assert.equal(calls[1].path, "/table-update-runs/dependency-attempt/graph/");
  calls[1].respond({ invocation_uid: "its-invocation", selected_node_id: "update:producer", head_ids: [], nodes: [], edges: [] });
  assert.equal((await pending).selected_node_id, "update:producer");
});


test("the import picker lists physical relations with a read-only request", async () => {
  const calls = transport();
  const pending = api.discoverSourceRelations("external-source", "sales reports");
  await Promise.resolve();
  const url = new URL(calls[0].path, "http://localhost");
  assert.equal(url.pathname, "/data-sources/external-source/relations/");
  assert.equal(url.searchParams.get("physical_schema"), "sales reports");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.body, undefined);
  const data = { data_source_uid: "external-source", physical_schema: "sales reports", relations: [
    { name: "Orders", relation_kind: "table", meta_table_uid: null, importable: true, blocked_reason: null },
  ] };
  calls[0].respond(data);
  assert.deepEqual(await pending, data);
});

test("import previews and commits use the API plan contract", async () => {
  const calls = transport();
  const command = { data_source_uid: "external-source", relation_names: ["Orders", "Current Orders"], dry_run: true };
  const preview = api.importRelations(command);
  await Promise.resolve();
  assert.equal(calls[0].path, "/meta-tables/import-from-data-source/");
  assert.deepEqual(JSON.parse(calls[0].init.body), command);
  calls[0].respond({ committed: false, relations: [] });
  assert.equal((await preview).committed, false);
  const commit = api.importRelations({ ...command, dry_run: false });
  await Promise.resolve();
  assert.equal(JSON.parse(calls[1].init.body).dry_run, false);
  calls[1].respond({ committed: true, relations: [] });
  assert.equal((await commit).committed, true);
});

test("relation browsing submits structured inputs without arbitrary SQL", async () => {
  const calls = transport();
  const selection = { columns: ["Order Total"], order_by: [{ column: "Order Total", direction: "desc" }], limit: 100, offset: 100 };
  const pending = api.readRelation("view-uid", selection);
  await Promise.resolve();
  assert.equal(calls[0].path, "/meta-tables/view-uid/read/");
  assert.deepEqual(JSON.parse(calls[0].init.body), selection);
  calls[0].respond({ rows: [{ "Order Total": 12 }], columns: ["Order Total"], has_more: false });
  assert.deepEqual((await pending).rows, [{ "Order Total": 12 }]);
});

test("only Local configures its runtime database from the Admin; the deployment declares the hosted one", async () => {
  assert.equal("selectHostedSource" in api, false, "hosted DataSource selection has no request");
  const calls = transport();
  const configuration = { path: "/tmp/workspace.sqlite" };
  const configured = api.configureRuntimeSource({ display_name: "Local MetaTables", class_type: "sqlite", configuration });
  await Promise.resolve();
  assert.equal(calls[0].path, "/runtime-bootstrap/configure/");
  assert.deepEqual(JSON.parse(calls[0].init.body).configuration, configuration);
  calls[0].respond({ status: "migration_required", managed_by: "settings" });
  assert.equal((await configured).managed_by, "settings");

  const message = "The deployment manages the hosted runtime database. Edit runtime_database or its Environment Secret, then deploy.";
  setTransport(async () => Response.json({ detail: message }, { status: 409 }));
  await assert.rejects(api.migrateRuntimeSource(), error => error.status === 409 && error.message === message);
});

test("a replaced runtime instance reloads the runtime context instead of asking the user", async () => {
  const calls = [];
  setTransport((path, init) => new Promise(resolve => calls.push({ path, init, resolve })));
  const context = api.runtimeContext();
  await Promise.resolve();
  calls[0].resolve(Response.json({ runtime_instance_id: "before" }));
  await context;
  let notified = 0;
  const stop = onRuntimeChanged(() => { notified += 1; });
  const read = api.sources("", 0);
  await Promise.resolve();
  assert.equal(calls[1].init.headers["X-MetaTables-Runtime-Instance"], "before");
  calls[1].resolve(Response.json({ detail: "API runtime changed; reload its context before continuing." }, { status: 409 }));
  await assert.rejects(read, /reloading its context/);
  assert.equal(notified, 1);
  stop();
});

test("a hosted log page is completed from the platform; a local one is returned as the API sent it", async () => {
  const { setPlatformSender } = await import("../src/platformLogs.ts");
  const run = "11111111-1111-4111-8111-111111111111", job = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const window = { start_time: "2026-11-29T09:00:00Z", end_time: "2026-11-29T10:00:00Z" };
  const asked = [];
  setPlatformSender(async request => {
    asked.push(new URL(request.url).pathname);
    return Response.json({ next_cursor: null, rows: [{ occurred_at: "2026-11-29T09:30:00Z", operation_uid: run, event: "example.produced" }] });
  });
  try {
    let calls = transport();
    const hosted = api.updateLogs("update", {});
    await Promise.resolve();
    calls[0].respond({ rows: [], next_cursor: null, availability: "platform", truncated: false,
      run_statuses: { [run]: "platform" }, job_run_uids: { [run]: job }, ...window });
    const page = await hosted;
    assert.deepEqual(asked, [`/api/v1/job-runs/${job}/logs/`]);
    assert.deepEqual([page.availability, page.rows.map(row => row.event)], ["available", ["example.produced"]]);

    calls = transport();
    const local = api.invocationLogs(run, { limit: 200 });
    await Promise.resolve();
    const sent = { rows: [{ uid: "0", run_uid: run, event: "local.line" }], next_cursor: null, availability: "available",
      truncated: false, run_statuses: { [run]: "available" }, job_run_uids: {}, ...window };
    calls[0].respond(sent);
    assert.deepEqual(await local, sent);
    assert.equal(asked.length, 1);
  } finally {
    setPlatformSender(null);
  }
});
