interface DiagramBoxProps {
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  sub: string;
  accent?: string;
}

function Box({ x, y, w, h, title, sub, accent = "#0369a1" }: DiagramBoxProps) {
  return (
    <g>
      <rect
        x={x}
        y={y}
        width={w}
        height={h}
        rx="6"
        fill="#ffffff"
        stroke={accent}
        strokeWidth="1.25"
      />
      <text
        x={x + w / 2}
        y={y + 22}
        textAnchor="middle"
        fill="#0f1115"
        fontSize="11.5"
        fontWeight="600"
        fontFamily="Inter, -apple-system, sans-serif"
      >
        {title}
      </text>
      <text
        x={x + w / 2}
        y={y + 39}
        textAnchor="middle"
        fill="#525866"
        fontSize="10"
        fontFamily="JetBrains Mono, monospace"
      >
        {sub}
      </text>
    </g>
  );
}

function Arrow({
  x1,
  y1,
  x2,
  y2,
  label,
  color = "#64748b",
  dashed = false,
  lx,
  ly,
}: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  label?: string;
  color?: string;
  dashed?: boolean;
  lx?: number;
  ly?: number;
}) {
  const midX = lx ?? (x1 + x2) / 2;
  const midY = ly ?? (y1 + y2) / 2 - 6;
  const pillW = label ? Math.max(36, label.length * 6.1 + 10) : 0;
  return (
    <g>
      <line
        x1={x1}
        y1={y1}
        x2={x2}
        y2={y2}
        stroke={color}
        strokeWidth="1.4"
        strokeDasharray={dashed ? "4 3" : undefined}
        markerEnd="url(#fb-arrow)"
      />
      {label && (
        <>
          <rect
            x={midX - pillW / 2}
            y={midY - 10}
            width={pillW}
            height={13}
            rx="3"
            fill="#f7f8fa"
            fillOpacity="0.95"
          />
          <text
            x={midX}
            y={midY}
            textAnchor="middle"
            fill={color}
            fontSize="9.5"
            fontWeight="500"
            fontFamily="JetBrains Mono, monospace"
          >
            {label}
          </text>
        </>
      )}
    </g>
  );
}

/** Tasks that have a drawn reference architecture. Others render nothing. */
const DIAGRAMMED_TASKS = new Set([
  "edge-rate-ledger",
  "collab-crdt-engine",
  "durable-etl-pipeline",
  "edge-cache-shield",
  "sandboxed-plugin-mesh",
]);

export function TaskArchitectureDiagram({ taskId }: { taskId: string }) {
  if (!DIAGRAMMED_TASKS.has(taskId)) return null;
  return (
    <div className="arch-svg-wrap">
      <svg
        viewBox="0 0 820 260"
        style={{ width: "100%", minWidth: 660, height: "auto", display: "block" }}
        role="img"
        aria-label={`Cloudflare reference architecture diagram for ${taskId}`}
      >
        <defs>
          <marker
            id="fb-arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
          </marker>
        </defs>

        {taskId === "edge-rate-ledger" && (
          <>
            <Box x={14} y={88} w={132} h={54} title="Clients / Load" sub="80-way /v1/consume" accent="#868c98" />
            <Box x={196} y={88} w={146} h={54} title="Worker Router" sub="Hono / edge entrypoint" accent="#ea580c" />
            <Box x={392} y={24} w={175} h={58} title="TenantMeterDO" sub="SQLite + Alarms + Dedup" accent="#15803d" />
            <Box x={392} y={102} w={175} h={54} title="USAGE_QUEUE" sub="Batched async flush" accent="#b45309" />
            <Box x={392} y={178} w={175} h={54} title="TIER_KV" sub="Plan limits & burst config" accent="#0369a1" />
            <Box x={625} y={40} w={175} h={58} title="LEDGER_DB (D1)" sub="Indexed settled ledger" accent="#0369a1" />
            <Box x={625} y={136} w={175} h={58} title="AUDIT_R2" sub="NDJSON billing exports" accent="#6d28d9" />

            <Arrow x1={146} y1={115} x2={194} y2={115} label="HTTP" color="#ea580c" />
            <Arrow x1={342} y1={98} x2={390} y2={58} label="Atomic Hot Path" color="#15803d" lx={334} ly={54} />
            <Arrow x1={342} y1={134} x2={390} y2={198} label="Tier read" color="#0369a1" dashed lx={342} ly={182} />
            <Arrow x1={480} y1={82} x2={480} y2={100} label="enqueue" color="#b45309" lx={516} ly={94} />
            <Arrow x1={567} y1={126} x2={623} y2={76} label="Batch settle" color="#0369a1" lx={598} ly={96} />
            <Arrow x1={567} y1={56} x2={623} y2={56} label="reconcile" color="#64748b" dashed lx={596} ly={48} />
            <Arrow x1={567} y1={68} x2={623} y2={156} label="export" color="#6d28d9" dashed lx={586} ly={158} />
          </>
        )}

        {taskId === "collab-crdt-engine" && (
          <>
            <Box x={14} y={88} w={138} h={54} title="Multiplayer WS" sub="concurrent clients" accent="#868c98" />
            <Box x={200} y={88} w={144} h={54} title="Worker Gateway" sub="/ws + /state + /search" accent="#ea580c" />
            <Box x={396} y={46} w={184} h={64} title="DocRoomDO" sub="WS Hibernation + SQLite" accent="#15803d" />
            <Box x={396} y={146} w={184} h={54} title="Edge Cache API" sub="caches.default state" accent="#0369a1" />
            <Box x={630} y={34} w={172} h={56} title="SNAPSHOT_R2" sub="Compacted doc + prune" accent="#6d28d9" />
            <Box x={630} y={128} w={172} h={60} title="SEARCH_DB (D1)" sub="FTS5 virtual index" accent="#b45309" />

            <Arrow x1={152} y1={115} x2={198} y2={115} label="WS/HTTP" color="#ea580c" />
            <Arrow x1={344} y1={104} x2={394} y2={78} label="LWW HLC merge" color="#15803d" lx={366} ly={74} />
            <Arrow x1={344} y1={126} x2={394} y2={166} label="GET /state" color="#0369a1" dashed lx={362} ly={162} />
            <Arrow x1={580} y1={62} x2={628} y2={62} label="compact" color="#6d28d9" />
            <Arrow x1={580} y1={94} x2={628} y2={148} label="index text" color="#b45309" lx={615} ly={114} />
            <Arrow x1={272} y1={142} x2={628} y2={176} label="GET /search?q= (<10ms FTS5)" color="#b45309" dashed lx={450} ly={224} />
          </>
        )}

        {taskId === "durable-etl-pipeline" && (
          <>
            <Box x={14} y={92} w={132} h={56} title="NDJSON Stream" sub="valid + poison pills" accent="#868c98" />
            <Box x={188} y={92} w={152} h={56} title="Ingest Worker" sub="TransformStream parser" accent="#ea580c" />
            <Box x={388} y={24} w={168} h={52} title="BatchDedupeDO" sub="batchId + eventId SQLite" accent="#15803d" />
            <Box x={388} y={96} w={168} h={54} title="EtlPipelineWorkflow" sub="step.do() auto-retries" accent="#b45309" />
            <Box x={388} y={176} w={168} h={52} title="ETL_QUEUE" sub="Async fan-out trigger" accent="#0369a1" />
            <Box x={614} y={32} w={186} h={58} title="LAKE_R2" sub="stage / quarantine / parts" accent="#6d28d9" />
            <Box x={614} y={134} w={186} h={60} title="CATALOG_DB (D1)" sub="Partition min/max pruning" accent="#0369a1" />

            <Arrow x1={146} y1={120} x2={186} y2={120} label="stream" color="#ea580c" />
            <Arrow x1={340} y1={104} x2={386} y2={52} label="dedupe" color="#15803d" lx={358} ly={66} />
            <Arrow x1={340} y1={120} x2={386} y2={120} label="202 start" color="#b45309" />
            <Arrow x1={340} y1={136} x2={386} y2={198} label="enqueue" color="#0369a1" dashed lx={356} ly={182} />
            <Arrow x1={556} y1={110} x2={612} y2={62} label="write parts" color="#6d28d9" lx={585} ly={74} />
            <Arrow x1={556} y1={134} x2={612} y2={160} label="register" color="#0369a1" lx={585} ly={162} />
            <Arrow x1={264} y1={92} x2={612} y2={48} label="quarantine/<batchId>" color="#c81e1e" dashed lx={470} ly={14} />
          </>
        )}

        {taskId === "edge-cache-shield" && (
          <>
            <Box x={14} y={92} w={132} h={54} title="CDN Clients" sub="50x herd + Range 206" accent="#868c98" />
            <Box x={186} y={92} w={148} h={54} title="L1 Cache API" sub="caches.default + SWR" accent="#ea580c" />
            <Box x={384} y={38} w={172} h={60} title="OriginShieldDO" sub="L2 Singleflight + Tag SQL" accent="#15803d" />
            <Box x={384} y={142} w={172} h={54} title="BREAKER_KV" sub="Origin circuit state" accent="#b45309" />
            <Box x={614} y={38} w={184} h={56} title="Upstream Origin" sub="<= 1 fetch on cold herd" accent="#868c98" />
            <Box x={614} y={134} w={184} h={58} title="RESERVE_R2 (L3)" sub="206 Range + STALE fallback" accent="#6d28d9" />

            <Arrow x1={146} y1={119} x2={184} y2={119} label="GET /cdn" color="#ea580c" />
            <Arrow x1={334} y1={104} x2={382} y2={68} label="L1 miss" color="#15803d" lx={354} ly={74} />
            <Arrow x1={334} y1={134} x2={382} y2={166} label="503 breaker" color="#b45309" dashed lx={352} ly={166} />
            <Arrow x1={556} y1={66} x2={612} y2={66} label="1 origin hit" color="#c81e1e" />
            <Arrow x1={556} y1={84} x2={612} y2={156} label="fill L3" color="#6d28d9" lx={600} ly={116} />
            <Arrow x1={334} y1={122} x2={612} y2={170} label="Range 206 / Stale" color="#6d28d9" dashed lx={472} ly={226} />
          </>
        )}

        {taskId === "sandboxed-plugin-mesh" && (
          <>
            <Box x={14} y={92} w={132} h={54} title="Tenant Invoke" sub="/v1/invoke/:t/:p" accent="#868c98" />
            <Box x={184} y={92} w={144} h={54} title="Host Worker" sub="Auth + Capability RPC" accent="#ea580c" />
            <Box x={378} y={24} w={172} h={58} title="TenantGuardDO" sub="Semaphore + Breaker + Vault" accent="#15803d" />
            <Box x={378} y={102} w={172} h={58} title="env.LOADER Isolate" sub="globalOutbound: null (SSRF=0)" accent="#c81e1e" />
            <Box x={378} y={180} w={172} h={50} title="WEBHOOK_QUEUE" sub="Async webhook fan-out" accent="#b45309" />
            <Box x={608} y={32} w={192} h={56} title="REGISTRY_DB (D1)" sub="Atomic version + rollback" accent="#0369a1" />
            <Box x={608} y={128} w={192} h={58} title="BUNDLE_R2" sub="SHA-256 ESM plugin store" accent="#6d28d9" />

            <Arrow x1={146} y1={119} x2={182} y2={119} label="POST" color="#ea580c" />
            <Arrow x1={328} y1={102} x2={376} y2={56} label="guard" color="#15803d" lx={346} ly={66} />
            <Arrow x1={328} y1={124} x2={376} y2={130} label="sandbox exec" color="#c81e1e" lx={352} ly={114} />
            <Arrow x1={328} y1={140} x2={376} y2={200} label="emit" color="#b45309" dashed lx={346} ly={186} />
            <Arrow x1={550} y1={52} x2={606} y2={52} label="version" color="#0369a1" />
            <Arrow x1={550} y1={134} x2={606} y2={156} label="load hash" color="#6d28d9" lx={578} ly={134} />
          </>
        )}
      </svg>
    </div>
  );
}
