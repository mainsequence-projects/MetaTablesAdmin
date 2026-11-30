import assert from "node:assert/strict";
import test from "node:test";
import { continuePlatformLogs, isPlatformCursor, localProxySender, MAX_PLATFORM_PAGES, readPlatformLogs, setPlatformSender } from "../src/platformLogs.ts";

globalThis.window = { location: { origin: "https://command-center.test" } };

const RUN = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222";
const JOB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", OTHER_JOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const at = seconds => new Date(Date.UTC(2026, 10, 29, 9, 0, seconds)).toISOString();
// What the MetaTables API answers for hosted runs: no rows, each run's Job run.
const apiPage = (jobRunUids = { [RUN]: JOB }) => ({
  rows: [], next_cursor: null, availability: "platform", truncated: false,
  run_statuses: Object.fromEntries(Object.keys(jobRunUids).map(uid => [uid, "platform"])),
  job_run_uids: jobRunUids, start_time: at(0), end_time: at(59),
});
const line = (runUid, event, seconds, fields = {}) => ({ occurred_at: at(seconds), operation_uid: runUid, event, level: "INFO", ...fields });

function host(answer) {
  const requests = [];
  setPlatformSender(async request => {
    const url = new URL(request.url);
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), headers: Object.fromEntries(request.headers) });
    return answer(url, requests.length);
  });
  return requests;
}

test("a hosted run's lines are read from the platform through the host, filtered to the run", async () => {
  const requests = host(() => Response.json({ next_cursor: null, rows: [
    line(RUN, "example.produced", 2),
    line(RUN, "dependency.call.completed", 1, { trace_id: "t", span_id: "s", parent_span_id: "p", http_method: "POST",
      route: "/meta-tables/filter/", status_code: 200, outcome: "success", duration_ms: 12.5, dependency_type: "release", dependency_name: "metatables" }),
    { operation_uid: "another-run", event: "must not appear" },
  ] }));
  const page = await readPlatformLogs(apiPage(), { limit: 200, level: "info" });
  assert.deepEqual(requests.map(request => request.path), [`/api/v1/job-runs/${JOB}/logs/`]);
  assert.deepEqual(requests[0].query, { operation_uid: RUN, start_time: at(0), end_time: at(59), limit: "500", level: "info" });
  // No credential leaves the page: the host adds the person's own.
  assert.deepEqual(requests[0].headers, { accept: "application/json" });
  assert.equal(page.availability, "available");
  assert.deepEqual(page.run_statuses, { [RUN]: "available" });
  assert.deepEqual(page.rows.map(row => row.event), ["dependency.call.completed", "example.produced"]);
  const span = page.rows[0];
  assert.deepEqual([span.level, span.duration_ms, span.status_code, span.route, span.parent_span_id], ["info", 12.5, 200, "/meta-tables/filter/", "p"]);
  assert.deepEqual(span.context, { operation_uid: RUN, trace_id: "t", span_id: "s" });
  assert.equal(page.rows[1].duration_ms, null);
});

test("a Job run the person may not read is their own access, asked once per Job run", async () => {
  for (const status of [403, 404]) {
    const requests = host(url => url.pathname.includes(OTHER_JOB)
      ? Response.json({ next_cursor: null, rows: [line(OTHER, "example.produced", 1)] })
      : new Response("{}", { status }));
    const third = "33333333-3333-4333-8333-333333333333";
    const page = await readPlatformLogs(apiPage({ [RUN]: JOB, [third]: JOB, [OTHER]: OTHER_JOB }), {});
    assert.deepEqual(page.run_statuses, { [RUN]: "access_required", [third]: "access_required", [OTHER]: "available" });
    assert.equal(page.availability, "partial");
    assert.equal(requests.filter(request => request.path.includes(JOB)).length, 1);
    assert.deepEqual(page.rows.map(row => row.run_uid), [OTHER]);
  }
});

test("a path the host does not serve, an outage and a direct link each have their own status", async () => {
  host(() => { throw Object.assign(new Error("not allowed"), { code: "not_allowed" }); });
  assert.deepEqual((await readPlatformLogs(apiPage(), {})).run_statuses, { [RUN]: "not_served" });
  host(() => new Response("upstream", { status: 502 }));
  assert.deepEqual((await readPlatformLogs(apiPage(), {})).run_statuses, { [RUN]: "error" });
  host(() => { throw new Error("offline"); });
  assert.deepEqual((await readPlatformLogs(apiPage(), {})).run_statuses, { [RUN]: "error" });
  // No host: the API's answer stands, and the page says where the lines are.
  setPlatformSender(null);
  const direct = await readPlatformLogs(apiPage(), {});
  assert.equal(direct.availability, "platform");
  assert.deepEqual(direct.rows, []);
  // A cancelled read is not a log status.
  host(() => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); });
  await assert.rejects(readPlatformLogs(apiPage(), {}), { name: "AbortError" });
});

test("further pages come from this page's snapshot, and platform paging stops at the budget", async () => {
  const requests = host(() => Response.json({ next_cursor: null, rows: [0, 1, 2].map(index => line(RUN, "example.produced", index)) }));
  const first = await readPlatformLogs(apiPage(), { limit: 2 });
  assert.equal(first.rows.length, 2);
  assert.ok(isPlatformCursor(first.next_cursor));
  const last = continuePlatformLogs({ limit: 2, cursor: first.next_cursor });
  assert.deepEqual([last.rows.length, last.next_cursor], [1, null]);
  assert.equal(requests.length, 1);
  assert.throws(() => continuePlatformLogs({ limit: 2, level: "error", cursor: first.next_cursor }), /Refresh the logs/);
  assert.throws(() => continuePlatformLogs({ limit: 2, cursor: "platform:gone:2" }), /Refresh the logs/);

  const endless = host(() => Response.json({ next_cursor: "more", rows: [line(RUN, "example.produced", 1)] }));
  const cut = await readPlatformLogs(apiPage(), {});
  assert.equal(endless.length, MAX_PLATFORM_PAGES);
  assert.equal(endless[1].query.cursor, "more");
  assert.ok(cut.truncated);
});

test("in local development the read goes through the dev server's platform proxy", async () => {
  const fetched = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    fetched.push({ url, headers: init.headers });
    return Response.json({ next_cursor: null, rows: [line(RUN, "example.produced", 1)] });
  };
  try {
    setPlatformSender(localProxySender);
    const page = await readPlatformLogs(apiPage(), {});
    assert.equal(page.availability, "available");
    assert.equal(fetched.length, 1);
    assert.ok(fetched[0].url.startsWith(`/__mainsequence__/api/v1/job-runs/${JOB}/logs/?operation_uid=${RUN}`));
    assert.deepEqual(fetched[0].headers, { accept: "application/json" });
  } finally {
    globalThis.fetch = realFetch;
    setPlatformSender(null);
  }
});
