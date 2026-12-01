import "./runExplorer.css";

import { lazy, Suspense, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ApplicationPageHeader, ApplicationPageStack } from "@dev-mainsequence/command-center-sdk/layout";
import { ResourceActionConfirmationDialog } from "@dev-mainsequence/command-center-sdk/views";
import { Copy, Network, PanelLeftClose, PanelLeftOpen, RefreshCw } from "lucide-react";
import { ApiError, metaTablesApi, type UpdateInvocation, type UpdateLog, type UpdateRun } from "../api";
import { detailPath } from "../navigation";
import { epoch, formatDuration, formatInstant, runTimeline, type RunTimeline as Timeline } from "../runTimeline";
import { headsLabel, pipelineNodeLabel, updaterNames, type HistoricalRunGraph } from "../updatePipeline";
import { Badge, Button, DetailSection, formatDate, RemoteContent, StatePanel, useRemote } from "../ui";
import { RunLogStream, useInvocationLogs, type LogScope } from "./RunLogStream";
import { RunTimeline, StateIcon, stateLabel } from "./RunTimeline";

const RunGraph = lazy(() => import("./UpdatePipelinePanel").then(module => ({ default: module.UpdatePipelineCanvas })));
const PAGE_SIZE = 25;
const outcome = (run: UpdateRun) => run.outcome || (run.result === "success" ? "succeeded" : run.result === "error" ? "failed" : "unfinished");
const tone = (value?: string) => value === "succeeded" ? "success" : value === "failed" ? "danger" : "warning";
type AttemptHref = (runUid: string, updateUid: string) => string;

function shortRunTime(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return formatDate(value);
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(value));
}

/** Attempts of one invocation stay together: its heads, then its dependencies in start order. */
export function invocationRows(runs: readonly UpdateRun[]) {
  const groups = new Map<string, UpdateRun[]>();
  for (const run of runs) groups.set(run.invocation_uid || run.uid, [...groups.get(run.invocation_uid || run.uid) ?? [], run]);
  const byStart = (a: UpdateRun, b: UpdateRun) => (epoch(a.started_at) ?? 0) - (epoch(b.started_at) ?? 0);
  return [...groups.values()].flatMap(members => {
    const heads = members.filter(run => run.invocation_head).sort(byStart);
    const rest = members.filter(run => !run.invocation_head).sort(byStart);
    return [...heads.map(run => ({ run, child: false })), ...rest.map(run => ({ run, child: heads.length > 0 }))];
  });
}

/** The updaters a page of attempts shows, named so two of one class read apart. */
export function attemptNames(runs: readonly UpdateRun[]) {
  return updaterNames(runs.flatMap(run => run.table_update_uid && run.updater_label
    ? [{ uid: run.table_update_uid, label: run.updater_label, update_hash: run.update_hash }] : []));
}
/** The heads the reader can see, in the invocation's own order, so a list row and its detail name it alike. */
const graphHeads = (graph: HistoricalRunGraph) => graph.head_ids.flatMap(id => graph.nodes.filter(node => node.id === id));

/** One selection drives the run summary, its invocation timeline and the invocation's logs. */
export function RunExplorer({ tableUid, updateUid, runUid, invocationUid, invocations = false, filters = {}, runPath, invocationPath, toolbar,
  title = "Run history", description = "Select a recorded attempt to inspect its invocation and logs." }: {
  tableUid?: string; updateUid?: string; runUid?: string | null;
  /** An invocation opened by its own uid, with no run selected; defaults to `?invocation=`. */
  invocationUid?: string | null;
  /** List invocations, one row each naming its heads, in place of run attempts. */
  invocations?: boolean;
  filters?: Record<string, string | number | undefined>;
  /** The selected run's location; defaults to the current page with `?run=`. */
  runPath?: (uid: string) => string;
  /** The selected invocation's location; defaults to the current page with `?invocation=`. */
  invocationPath?: (uid: string) => string;
  /** Filter controls; they head the history they narrow. */
  toolbar?: ReactNode;
  title?: string; description?: string;
}) {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const [historyExpanded, setHistoryExpanded] = useState(true);
  const historyId = useId();
  const [offset, setOffset] = useState(0);
  const [generation, setGeneration] = useState(0);
  const selectedUid = runUid || search.get("run");
  const selectedInvocation = selectedUid ? null : invocationUid || search.get("invocation");
  const scope = JSON.stringify([tableUid, updateUid, filters, invocations]);
  useEffect(() => setOffset(0), [scope]);
  const history = useRemote(`run-history-${scope}-${offset}-${generation}`, async (signal): Promise<{ count: number; runs: UpdateRun[]; invocations: UpdateInvocation[] }> => {
    if (invocations) {
      const page = await metaTablesApi.listInvocations({ ...filters, limit: PAGE_SIZE, offset }, signal);
      return { count: page.count, runs: [], invocations: page.results };
    }
    const page = await (tableUid ? metaTablesApi.tableRuns(tableUid, offset, signal, PAGE_SIZE)
      : updateUid ? metaTablesApi.updateRuns(updateUid, offset, signal, PAGE_SIZE)
        : metaTablesApi.listRuns({ ...filters, limit: PAGE_SIZE, offset }, signal));
    return { count: page.count, runs: page.results, invocations: [] };
  });
  const href = (uid: string) => {
    if (runPath) return runPath(uid);
    const next = new URLSearchParams(search);
    next.set("run", uid);
    next.delete("node");
    next.delete("invocation");
    return `?${next}`;
  };
  const invocationHref = (uid: string) => {
    if (invocationPath) return invocationPath(uid);
    const next = new URLSearchParams(search);
    next.set("invocation", uid);
    next.delete("node");
    next.delete("run");
    return `?${next}`;
  };
  // Another updater's attempt is outside an updater-scoped history; open it in Runs.
  const attemptHref: AttemptHref = (run, update) => updateUid && update !== updateUid ? `/runs/${encodeURIComponent(run)}` : href(run);
  const select = (uid: string, replace = false) => navigate(href(uid), { replace });
  const firstUid = history.status === "ready" ? history.data.runs[0]?.uid : undefined;
  const firstInvocation = history.status === "ready" ? history.data.invocations[0]?.uid : undefined;
  useEffect(() => {
    if (selectedUid || selectedInvocation) return;
    if (firstUid) select(firstUid, true);
    else if (firstInvocation) navigate(invocationHref(firstInvocation), { replace: true });
  }, [selectedUid, selectedInvocation, firstUid, firstInvocation]);
  const filtered = Object.values(filters).some(Boolean);
  return <DetailSection title={title} description={description}
    actions={<><Button size="small" variant="secondary" aria-expanded={historyExpanded} aria-controls={historyId} onClick={() => setHistoryExpanded(value => !value)}>
      {historyExpanded ? <PanelLeftClose size={16} aria-hidden="true" /> : <PanelLeftOpen size={16} aria-hidden="true" />}{historyExpanded ? "Hide history" : "Show history"}
    </Button><Button size="small" onClick={() => setGeneration(value => value + 1)}><RefreshCw size={16} aria-hidden="true" />Refresh runs</Button></>}>
    <div className="mt-runs" data-run-explorer data-history-collapsed={!historyExpanded || undefined}>
      <div id={historyId} className="mt-runs__history-panel" hidden={!historyExpanded}><ApplicationPageStack as="section" className="mt-runs__history" aria-label="Run history">
        {toolbar && <div className="mt-runs__filters" role="group" aria-label="Run filters">{toolbar}</div>}
        <RemoteContent state={history} loading="Loading runs…">{page => <>
          <div className="mt-runs__count">{page.count} {invocations ? page.count === 1 ? "invocation" : "invocations" : page.count === 1 ? "run attempt" : "run attempts"} · Newest first</div>
          {page.invocations.length ? <ol className="mt-runs__list" aria-label="Invocations">{page.invocations.map(item => {
            const name = headsLabel(item.heads.map(head => head.label), item.head_count);
            const headNames = [...updaterNames(item.heads.map(head => ({ ...head, uid: head.update_uid }))).values()];
            return <li key={item.uid}><Button size="small" variant={item.uid === selectedInvocation ? "secondary" : "ghost"} className="mt-runs__item"
              title={`${formatInstant(item.started_at)} · ${item.outcome} · ${headNames.join(", ") || name} · ${item.uid}`}
              aria-current={item.uid === selectedInvocation ? "true" : undefined} onClick={() => navigate(invocationHref(item.uid))}
              aria-label={`Invocation ${formatInstant(item.started_at)}, ${item.outcome}, ${name}, ${item.uid}`}><span className="mt-runs__item-content">
              <span className="mt-runs__status" data-outcome={item.outcome} aria-hidden="true" />
              <time dateTime={item.started_at || undefined}>{shortRunTime(item.started_at)}</time>
              <span className="mt-runs__source">{name}</span>
              <span className="mt-runs__duration">{formatDuration(item.duration_seconds)}</span>
            </span></Button></li>;
          })}</ol>
          : page.runs.length ? <ol className="mt-runs__list" aria-label="Run attempts">{invocationRows(page.runs).map(({ run, child }) => {
            const updater = attemptNames(page.runs).get(run.table_update_uid ?? "") || run.updater_label || run.table_update_uid || "Update";
            return <li key={run.uid} data-child={child || undefined}><Button size="small" variant={run.uid === selectedUid ? "secondary" : "ghost"} className="mt-runs__item"
              title={`${formatInstant(run.started_at)} · ${outcome(run)} · ${updater} · ${run.uid}`} aria-current={run.uid === selectedUid ? "true" : undefined}
              onClick={() => select(run.uid)} aria-label={`Run ${formatInstant(run.started_at)}, ${outcome(run)}, ${run.uid}`}><span className="mt-runs__item-content">
              <span className="mt-runs__status" data-outcome={outcome(run)} aria-hidden="true" />
              <time dateTime={run.started_at || undefined}>{shortRunTime(run.started_at)}</time>
              <span className="mt-runs__source">{updater}</span>
              <span className="mt-runs__duration">{formatDuration(run.duration_seconds)}</span>
            </span></Button></li>;
          })}</ol>
            : filtered ? <StatePanel embedded title="No matching runs">Change or clear the filters.</StatePanel>
              : <StatePanel embedded title="No runs yet">No executions match this view.</StatePanel>}
          {page.count > PAGE_SIZE && <div className="mt-runs__pagination" role="group" aria-label="Run history pages">
            <Button size="small" variant="ghost" disabled={offset === 0} onClick={() => setOffset(value => Math.max(0, value - PAGE_SIZE))}>Previous</Button>
            <span>{page.count ? `${offset + 1}–${Math.min(offset + PAGE_SIZE, page.count)}` : "0"}</span>
            <Button size="small" variant="ghost" disabled={offset + PAGE_SIZE >= page.count} onClick={() => setOffset(value => value + PAGE_SIZE)}>Next</Button>
          </div>}
        </>}</RemoteContent>
      </ApplicationPageStack></div>
      <section className="mt-runs__detail" aria-label="Selected run">
        {selectedUid ? <SelectedRun key={`${selectedUid}-${generation}`} uid={selectedUid} tableUid={tableUid} updateUid={updateUid} attemptHref={attemptHref}
          onEnded={() => setGeneration(value => value + 1)}
          historyRecord={history.status === "ready" ? history.data.runs.find(run => run.uid === selectedUid) : undefined} />
          : selectedInvocation ? <SelectedInvocation key={`${selectedInvocation}-${generation}`} uid={selectedInvocation} attemptHref={attemptHref} />
          : <StatePanel embedded title="Select a run">Its invocation timeline will appear here.</StatePanel>}
      </section>
    </div>
  </DetailSection>;
}

/** What the API's refusal of an end means to the person who asked for it. */
function endRunRefusal(cause: unknown) {
  if (cause instanceof ApiError && (cause.status === 403 || cause.status === 404))
    return "You need editor or owner on this updater's table to end its runs.";
  if (cause instanceof ApiError && cause.status === 409) return "This run already ended, or it no longer holds its updater. Refresh the run.";
  return cause instanceof Error ? cause.message : "The run could not be ended.";
}

/** The way out for a run whose process stopped without reporting: nothing else ends it. */
function EndRunAsFailed({ run, updaterLabel, onEnded }: { run: UpdateRun; updaterLabel?: string; onEnded: () => void }) {
  const [asking, setAsking] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const updateUid = run.table_update_uid;
  if (!updateUid) return null;
  async function confirm() {
    setWorking(true); setError(null);
    try {
      await metaTablesApi.endRunAsFailed(updateUid!, run.uid);
      setAsking(false);
      onEnded();
    } catch (cause) { setError(endRunRefusal(cause)); }
    finally { setWorking(false); }
  }
  return <>
    <Button variant="secondary" size="small" onClick={() => { setError(null); setAsking(true); }}>End as failed</Button>
    {asking && <ResourceActionConfirmationDialog title="End this run as failed"
      actionLabel={`End the run of ${updaterLabel || "this updater"} as failed`}
      description="The run is recorded as failed with the reason process stopped, and its updater is free to run again. Everything downstream of it in the invocation is blocked."
      warning="Do this only when the run's process is gone. A process that is still running keeps calculating, and another run can then start the same updater beside it."
      tone="danger" confirmationValue="" onConfirmationValueChange={() => {}} confirmButtonLabel="End as failed" pending={working} presentation="auto"
      error={error ?? undefined} onClose={() => { setAsking(false); setError(null); }} onConfirm={confirm} />}
  </>;
}

function SelectedRun({ uid, tableUid, updateUid, historyRecord, attemptHref, onEnded }: {
  uid: string; tableUid?: string; updateUid?: string; historyRecord?: UpdateRun; attemptHref: AttemptHref; onEnded: () => void;
}) {
  const remote = useRemote(`run-detail-${uid}`, signal => metaTablesApi.run(uid, signal));
  const context = useRemote(`run-graph-${uid}`, signal => metaTablesApi.runGraph(uid, signal));
  const graph = context.status === "ready" && context.data.availability === "available" ? context.data : undefined;
  const timeline = useMemo(() => graph && runTimeline(graph), [graph]);
  const [scope, setScope] = useState<LogScope>("invocation");
  const [level, setLevel] = useState("");
  const [hoveredLog, setHoveredLog] = useState<string | null>(null);
  const logs = useInvocationLogs(uid, graph ? scope : "attempt", level);
  return <RemoteContent state={remote} loading="Loading the selected run…">{run => {
    const updater = graph?.nodes.find(node => node.kind === "update" && node.uid === run.table_update_uid);
    const updaterLabel = (updater && pipelineNodeLabel(updater)) || run.updater_label || historyRecord?.updater_label;
    const scopedNode = tableUid ? `table:${tableUid}` : updateUid ? `update:${updateUid}` : null;
    if ((updateUid && run.table_update_uid !== updateUid) || (scopedNode && graph && !graph.nodes.some(node => node.id === scopedNode))) {
      return <StatePanel embedded title="Run unavailable in this view">The selected run does not contain this resource under your current access. Select another run.</StatePanel>;
    }
    const attemptLabels = new Map(graph?.nodes.filter(node => node.kind === "update" && node.run_uid).map(node => [node.run_uid!, pipelineNodeLabel(node)]));
    if (!attemptLabels.has(run.uid)) attemptLabels.set(run.uid, updaterLabel || run.table_update_uid || run.uid);
    return <ApplicationPageStack>
      <RunSummary run={run} updaterLabel={updaterLabel} graph={graph} scoped={Boolean(tableUid || updateUid)} />
      {outcome(run) === "unfinished" && <StatePanel embedded title="Completion not recorded"
        action={<EndRunAsFailed run={run} updaterLabel={updaterLabel} onEnded={onEnded} />}>
        States show the last reported progress; they do not confirm the client is still running. A run whose process is gone holds its updater until it is ended.
      </StatePanel>}
      <RemoteContent state={context} loading="Loading execution context…">{saved => saved.availability === "available" && timeline
        ? <InvocationSection graph={saved} timeline={timeline} runUid={run.uid} logs={logs.rows} hoveredLog={hoveredLog} onHoverLog={setHoveredLog} attemptHref={attemptHref} />
        : <StatePanel embedded title="Historical graph unavailable">This run has no captured invocation graph. Its details and logs remain accessible.</StatePanel>}
      </RemoteContent>
      <RunLogStream logs={logs} origin={timeline?.origin ?? epoch(run.started_at)} originLabel={timeline ? "invocation" : "run"} attemptLabels={attemptLabels}
        runUid={run.uid} scope={graph ? scope : undefined} onScopeChange={setScope} level={level} onLevelChange={setLevel} hoveredLog={hoveredLog} onHoverLog={setHoveredLog} />
    </ApplicationPageStack>;
  }}</RemoteContent>;
}

/** An invocation opened by its own uid: the whole graph with no run selected, as a dependencies-only run or a blocked head needs. */
function SelectedInvocation({ uid, attemptHref }: { uid: string; attemptHref: AttemptHref }) {
  const context = useRemote(`invocation-graph-${uid}`, signal => metaTablesApi.invocationGraph(uid, signal));
  return <RemoteContent state={context} loading="Loading the invocation…">{graph => {
    if (graph.availability !== "available") return <StatePanel embedded title="Historical graph unavailable">This invocation has no saved graph.</StatePanel>;
    const anyRun = graph.nodes.find(node => node.kind === "update" && node.run_uid)?.run_uid;
    return <ApplicationPageStack>
      <ApplicationPageHeader className="mt-run-header" aria-label="Selected invocation summary" titleAs="h3" eyebrow="Invocation"
        title={<span className="mt-run-header__title"><StateIcon state={graph.outcome ?? "unfinished"} size={20} />{headsLabel(graphHeads(graph).map(node => node.label), graph.head_ids.length)}</span>}
        description={<span className="mt-run-header__facts">
          <Badge tone={tone(graph.outcome)}>{stateLabel(graph.outcome)}</Badge>
          <span className="mt-run-header__duration">{formatDuration(graph.duration_seconds)}</span>
          <span>Started {formatInstant(graph.started_at)}</span>
          <span className="mt-run-header__uid">Invocation {uid}<Button iconOnly size="small" variant="ghost" aria-label="Copy invocation UID" title="Copy invocation UID"
            onClick={() => void navigator.clipboard?.writeText(uid)}><Copy size={14} aria-hidden="true" /></Button></span>
        </span>} />
      {graph.outcome === "unfinished" && <StatePanel embedded title="Completion not recorded">States show the last reported progress; they do not confirm the client is still running.</StatePanel>}
      {anyRun ? <InvocationWithLogs graph={graph} anyRun={anyRun} attemptHref={attemptHref} />
        : <InvocationSection graph={graph} timeline={runTimeline(graph)} runUid="" logs={[]} hoveredLog={null} onHoverLog={() => undefined} attemptHref={attemptHref} />}
    </ApplicationPageStack>;
  }}</RemoteContent>;
}

/** The invocation's logs are read through any of its runs; none is singled out. */
function InvocationWithLogs({ graph, anyRun, attemptHref }: { graph: HistoricalRunGraph; anyRun: string; attemptHref: AttemptHref }) {
  const timeline = useMemo(() => runTimeline(graph), [graph]);
  const [level, setLevel] = useState("");
  const [hoveredLog, setHoveredLog] = useState<string | null>(null);
  const logs = useInvocationLogs(anyRun, "invocation", level);
  const attemptLabels = new Map(graph.nodes.filter(node => node.kind === "update" && node.run_uid).map(node => [node.run_uid!, pipelineNodeLabel(node)]));
  return <>
    <InvocationSection graph={graph} timeline={timeline} runUid="" logs={logs.rows} hoveredLog={hoveredLog} onHoverLog={setHoveredLog} attemptHref={attemptHref} />
    <RunLogStream logs={logs} origin={timeline.origin} originLabel="invocation" attemptLabels={attemptLabels}
      runUid={anyRun} onScopeChange={() => undefined} level={level} onLevelChange={setLevel} hoveredLog={hoveredLog} onHoverLog={setHoveredLog} />
  </>;
}

/** The selected record's identity, outcome and role; the invocation section supplies the context. */
function RunSummary({ run, updaterLabel, graph, scoped }: { run: UpdateRun; updaterLabel?: string; graph?: HistoricalRunGraph; scoped: boolean }) {
  const navigate = useNavigate();
  const updater = graph?.nodes.find(node => node.kind === "update" && node.uid === run.table_update_uid);
  const output = graph?.nodes.find(node => node.uid === updater?.output_table_uid && node.kind !== "update");
  const result = outcome(run);
  const invocation = run.invocation_uid || graph?.invocation_uid || null;
  const head = graph ? graph.head_ids.includes(`update:${run.table_update_uid}`) : Boolean(run.invocation_head);
  const role = !graph ? "Run attempt" : head ? graph.head_ids.length > 1 ? `Head · one of ${graph.head_ids.length} in its invocation` : "Head of its invocation"
    : `Dependency · ${headsLabel(graphHeads(graph).map(node => node.label), graph.head_ids.length)} invocation`;
  const action = (label: string, path: string) => <Button variant="secondary" size="small" title={path} onClick={() => navigate(path)}>{label}</Button>;
  return <ApplicationPageHeader className="mt-run-header" aria-label="Selected run summary" titleAs="h3" eyebrow={role}
    title={<span className="mt-run-header__title"><StateIcon state={result} size={20} />{updaterLabel || run.table_update_uid || "Run"}</span>}
    description={<span className="mt-run-header__facts">
      <Badge tone={tone(result)}>{stateLabel(result)}</Badge>
      <span className="mt-run-header__duration">{formatDuration(run.duration_seconds)}</span>
      <span>Started {formatInstant(run.started_at)}</span>
      <span className="mt-run-header__uid">Run {run.uid}<Button iconOnly size="small" variant="ghost" aria-label="Copy run UID" title="Copy run UID"
        onClick={() => void navigator.clipboard?.writeText(run.uid)}><Copy size={14} aria-hidden="true" /></Button></span>
    </span>}
    actions={<div className="mt-runs__links" role="group" aria-label="Run resources">
      {run.table_update_uid && action("Open updater", detailPath("data-updates", run.table_update_uid))}
      {output && action(`Output: ${pipelineNodeLabel(output)}`, detailPath(output.kind === "time_index_table" ? "time-index-meta-tables" : "tables", output.uid))}
      {run.table_update_uid && action("All runs of this updater", `/runs?updater=${encodeURIComponent(run.table_update_uid)}`)}
      {invocation && action("Invocation", `/runs?invocation=${encodeURIComponent(invocation)}`)}
      {scoped && action("Run permalink", `/runs/${encodeURIComponent(run.uid)}`)}
    </div>} />;
}

function InvocationSection({ graph, timeline, runUid, logs, hoveredLog, onHoverLog, attemptHref }: {
  graph: HistoricalRunGraph; timeline: Timeline; runUid: string; logs: readonly UpdateLog[];
  hoveredLog: string | null; onHoverLog: (uid: string | null) => void; attemptHref: AttemptHref;
}) {
  const [lineage, setLineage] = useState(false);
  const [selectedNode, setSelectedNode] = useState<string | null>(null);
  const lineageId = useId();
  const attempts = timeline.rows.filter(row => row.node.run_uid).length;
  return <DetailSection title="Invocation" titleAs="h3"
    description={[`${headsLabel(graphHeads(graph).map(node => node.label), graph.head_ids.length)} invocation`, stateLabel(graph.outcome), formatDuration(graph.duration_seconds),
      `${attempts} ${attempts === 1 ? "attempt" : "attempts"}`, `started ${formatInstant(graph.started_at)}`].join(" · ")}
    actions={<Button size="small" variant={lineage ? "secondary" : "ghost"} aria-expanded={lineage} aria-controls={lineageId}
      onClick={() => setLineage(value => !value)}><Network size={16} aria-hidden="true" />Lineage graph</Button>}>
    {graph.partial && <StatePanel embedded title="Partial invocation">Some attempts and tables are hidden by your current table access.</StatePanel>}
    <RunTimeline timeline={timeline} currentRunUid={runUid} logs={logs} hoveredLog={hoveredLog} onHoverLog={onHoverLog} attemptHref={attemptHref} />
    <div id={lineageId} className="mt-run-lineage" hidden={!lineage}>{lineage && <Suspense fallback={<StatePanel embedded title="Loading lineage graph…" />}>
      {/* The whole graph of the invocation, every head marked. Lanes and "This update" follow the opened record, if any. */}
      <RunGraph graph={{ ...graph, root_id: graph.selected_node_id || "" }} headIds={graph.head_ids} historical selectedNodeId={selectedNode} onSelectNode={setSelectedNode} />
    </Suspense>}</div>
  </DetailSection>;
}
