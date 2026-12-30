import { useState, useEffect } from "react";
import { apiRequest } from "@/lib/api";
const root = "/api/admin/evidence";
const history = "/api/billing/history";
const tabs = [
  "Customer Overview",
  "Registration & Consent",
  "Login History",
  "Website Activity",
  "Searches & Exports",
  "Subscription History",
  "Payments & Receipts",
  "Email Communications",
  "Cancellation & Refund History",
  "Disputes & Evidence",
];
const et = (v) =>
  v
    ? new Date(v).toLocaleString("en-US", {
        timeZone: "America/New_York",
        timeZoneName: "short",
      })
    : "Unavailable";
const price = (v, c = "usd") =>
  v == null
    ? "Unavailable"
    : new Intl.NumberFormat("en-US", { style: "currency", currency: c }).format(
        v / 100,
      );
const btn =
  "rounded-lg border border-cyan-600/50 px-3 py-2 text-sm hover:bg-cyan-600/20 disabled:opacity-50";
const input =
  "min-w-0 max-w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white";
const post = (body) => ({ method: "POST", body: JSON.stringify(body) });
function useRecords(path) {
  const [result, set] = useState({});
  useEffect(() => {
    let active = true;
    const timer = setTimeout(
      () =>
        apiRequest(path)
          .then((data) => {
            if (active) set({ data, path });
          })
          .catch((e) => {
            if (active) set({ error: e.message, path });
          }),
      180,
    );
    return () => {
      clearTimeout(timer);
      active = false;
    };
  }, [path]);
  return result.path === path ? result : {};
}
function save(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function Links({ path, row }) {
  const [error, setError] = useState("");
  async function openDocument(type, ref) {
    try {
      const url = path + "/document/" + type + "/" + encodeURIComponent(ref);
      const { ticket } = await apiRequest(url, post({}));
      window.location.assign(url + "?ticket=" + encodeURIComponent(ticket));
    } catch (e) {
      setError(e.message);
    }
  }
  return (
    <span className="flex flex-wrap gap-3 underline">
      {row.charge && (
        <button
          type="button"
          onClick={() => openDocument("receipt", row.charge)}
        >
          Receipt
        </button>
      )}
      {row.invoice && (
        <button
          type="button"
          onClick={() => openDocument("invoice", row.invoice)}
        >
          Invoice PDF
        </button>
      )}
      {error && <span role="alert">{error}</span>}
    </span>
  );
}
function Pager({ page, set, count }) {
  return (
    <div className="flex items-center gap-2">
      <button className={btn} disabled={!page} onClick={() => set(page - 1)}>
        Previous
      </button>
      {page + 1}
      <button
        className={btn}
        disabled={count < 50}
        onClick={() => set(page + 1)}
      >
        Next
      </button>
    </div>
  );
}
export function CustomerBilling({ refresh }) {
  const [page, set] = useState(0);
  const { data: d, error } = useRecords(
    history + "?" + new URLSearchParams({ page, refresh }),
  );
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => tick(Date.now()), 60000);
    return () => clearInterval(t);
  }, []);
  if (!d) return <p>{error || "Loading payment details…"}</p>;
  return (
    <div className="mt-4 space-y-3 text-sm text-navy-200">
      <p>
        {d.status} • {d.interval || "Billing interval unavailable"} •{" "}
        {d.extraStates ?? "—"} additional states • {d.extraUsers ?? "—"}{" "}
        additional seats
      </p>
      {d.status === "trialing" && d.trialEnd && (
        <p>
          Trial ends {et(d.trialEnd)} (
          {Math.max(0, Math.ceil((Date.parse(d.trialEnd) - now) / 60000))}{" "}
          minutes left)
        </p>
      )}
      <p>
        {d.cancelAt
          ? "Renewal canceled. Access ends " + et(d.cancelAt)
          : d.next
            ? "Next estimated payment " +
              price(d.amount, d.currency) +
              " on " +
              et(d.next)
            : "No upcoming estimate available."}
      </p>
      <h3 className="font-bold">Payment history</h3>
      {!d.payments.length && <p>No recorded payments on this page.</p>}
      {d.payments.map((r) => (
        <div className="border-t border-slate-600 py-2" key={r.charge}>
          {et(r.paid)} • {price(r.amount, r.currency)}{" "}
          {+r.refunded > 0 && " • Refunded " + price(r.refunded, r.currency)}
          <Links path={history} row={r} />
        </div>
      ))}
      <Pager page={page} set={set} count={d.payments.length} />
      <p>
        Don't recognize a charge? Contact our billing support team and we'll be
        happy to help identify the transaction.{" "}
        <a className="underline" href={"mailto:" + d.support}>
          {d.support}
        </a>
      </p>
    </div>
  );
}
function Review({ path, row }) {
  const [reason, choose] = useState(row.facts.reason);
  const [note, edit] = useState("");
  const [attach, setAttach] = useState(false);
  const [busy, setBusy] = useState(false);
  const [review, show] = useState();
  const [message, status] = useState("");
  const [part, select] = useState("all");
  const url = path + "/case/" + row.dispute;
  useEffect(() => {
    let active = true;
    apiRequest(url, post({ action: "review", reason }))
      .then((r) => {
        if (active) show(r);
      })
      .catch((e) => status(e.message));
    return () => {
      active = false;
    };
  }, [url, reason]);
  async function generate(action) {
    const confirm =
      action === "draft" &&
      window.confirm(
        attach
          ? "Upload the full combined PDF, including customer information, to Stripe and save an unsubmitted draft?"
          : "Save the reviewed evidence text in Stripe as an unsubmitted draft?",
      );
    if (busy || (action === "draft" && !confirm)) return;
    setBusy(true);
    status("");
    try {
      const response = await fetch(url, {
        ...post({
          action,
          reason,
          note,
          part,
          digest: review.digest,
          confirm,
          attach,
        }),
        headers: { "Content-Type": "application/json" },
      });
      if (!response.ok)
        throw Error(
          (await response.json()).error || "Unable to prepare evidence",
        );
      if (action === "pdf")
        save(await response.blob(), row.dispute + "-" + part + ".pdf");
      else status((await response.json()).message);
    } catch (e) {
      status(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3 rounded-xl border border-cyan-700 p-4">
      <h3 className="font-bold">
        {row.dispute} • {row.charge} •{" "}
        {price(row.facts.amount, row.facts.currency)} • {row.facts.status}
      </h3>
      <p>
        Due {et(row.facts.deadline)} • Fees{" "}
        {price(row.facts.fee, row.facts.currency)}
      </p>
      {review && (
        <>
          <select
            aria-label="Review reason"
            className={input}
            value={reason}
            onChange={(e) => choose(e.target.value)}
          >
            {[...new Set([row.facts.reason, ...review.reasons])].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
          {review.warnings.map((w) => (
            <p key={w} className="text-amber-300">
              {w}
            </p>
          ))}
          {review.lines.map((block, i) =>
            block ? (
              <details key={i}>
                <summary>{block[0]}</summary>
                <div className="whitespace-pre-line py-2">
                  {block.slice(1).join("\n")}
                </div>
              </details>
            ) : null,
          )}
          <label className="flex gap-2">
            <input
              type="checkbox"
              checked={attach}
              onChange={(e) => setAttach(e.target.checked)}
            />
            Include the combined PDF in the Stripe draft after confirmation
          </label>
          <textarea
            className={input + " w-full"}
            placeholder="Add a factual owner statement for review"
            maxLength={1800}
            value={note}
            onChange={(e) => edit(e.target.value)}
          />
          <select
            aria-label="Evidence file"
            className={input}
            value={part}
            onChange={(e) => select(e.target.value)}
          >
            {[
              "all",
              "uncategorized_file",
              "signup_disclosure",
              "receipt",
              "service_documentation",
              "customer_communication",
              "cancellation_policy",
            ].map((x, i) =>
              i === 0 || review.lines[i - 1] ? (
                <option key={x} value={x}>
                  {i ? review.lines[i - 1][0] : "Combined PDF"}
                </option>
              ) : null,
            )}
          </select>
          <div className="flex flex-wrap gap-3">
            <button
              className={btn + " bg-cyan-800 text-white"}
              disabled={busy || review.reason !== reason}
              onClick={() => generate("pdf")}
            >
              Generate Dispute Evidence PDF
            </button>
            <button
              className={btn}
              disabled={busy || review.reason !== reason}
              onClick={() => generate("draft")}
            >
              Prepare Stripe Dispute Response
            </button>
          </div>
          <p>
            The section selector applies to downloads. Review attachments, fees
            and deadlines in Stripe before submitting.
          </p>
        </>
      )}
      <p role="status">{message}</p>
    </section>
  );
}
function Customer({ id }) {
  const [filter, change] = useState({ tab: 0, page: 0 });
  const [holdError, warn] = useState("");
  const path = root + "/" + id;
  const { data, error } = useRecords(path + "?" + new URLSearchParams(filter));
  function modify(key, value) {
    change({ ...filter, page: 0, [key]: value });
  }
  return (
    <div className="space-y-4 break-words">
      <div className="flex flex-wrap gap-2">
        {tabs.map((name, i) => (
          <button
            key={name}
            className={
              btn + (i === filter.tab ? " bg-cyan-800 text-white" : "")
            }
            onClick={() => modify("tab", i)}
          >
            {name}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        {["from", "to", "type", "ref"].map((k, i) => (
          <label key={k} className="grid gap-1">
            {
              [
                "From (ET)",
                "Through (ET)",
                "Event type",
                "Invoice, subscription, charge, intent or dispute ID",
              ][i]
            }
            <input
              className={input}
              type={i < 2 ? "date" : "search"}
              onChange={(e) => modify(k, e.target.value)}
            />
          </label>
        ))}
      </div>
      {error && <p>{error}</p>}
      {data && (
        <>
          <h3 className="font-bold">
            {data.user.name} • {data.user.email} • #{id} • {data.user.plan} •{" "}
            {data.user.subscription_status}
          </h3>
          <button
            className={btn}
            onClick={async () => {
              if (
                !window.confirm(
                  data.held
                    ? "Release manual hold? Active dispute holds are preserved."
                    : "Preserve these records against routine deletion?",
                )
              )
                return;
              try {
                await apiRequest(path + "/hold", post({ enabled: !data.held }));
                modify("rev", Date.now());
                warn("");
              } catch (e) {
                warn(e.message);
              }
            }}
          >
            {data.held ? "Release manual hold" : "Place manual hold"}
          </button>
          <span>{holdError}</span>
          {data.phases.map((p) => (
            <p key={p.sub}>
              {p.sub}{" "}
              {p.start && " • Trial " + et(p.start) + " – " + et(p.finish)}{" "}
              {p.canceled && " • Cancellation " + et(p.canceled)}
            </p>
          ))}
          {filter.tab === 9 &&
            data.disputes.map((row) => (
              <Review key={row.dispute} row={row} path={path} />
            ))}
          <button
            className={btn}
            onClick={() =>
              save(
                new Blob([JSON.stringify(data.events, null, 2)], {
                  type: "application/json",
                }),
                "records-" + id + ".json",
              )
            }
          >
            Download filtered records • current page
          </button>
          {data.events.map((r) => {
            const phase = data.phases.find((p) =>
              r.sub
                ? p.sub === r.sub
                : p.start && r.occurred >= p.start && r.occurred <= p.finish,
            );
            const payment = data.payments.find(
              (p) =>
                p.paid && p.paid <= r.occurred && (!r.sub || p.sub === r.sub),
            );
            return (
              <details className="border-t border-slate-700 py-3" key={r.id}>
                <summary className="cursor-pointer">
                  {et(r.occurred)} • {r.kind} • {r.source}{" "}
                  {phase?.canceled && phase.canceled <= r.occurred
                    ? " • after cancellation"
                    : phase?.finish && r.occurred <= phase.finish
                      ? " • trial"
                      : ""}{" "}
                  {payment && " • on/after " + payment.charge}
                </summary>
                {r.kind === "consent" && r.facts.proof && (
                  <a
                    className="underline"
                    href={path + "/disclosure/" + r.facts.id}
                  >
                    Download archived disclosure HTML
                  </a>
                )}
                <Links row={r} path={path} />
                <pre className="whitespace-pre-wrap break-all p-2 text-xs">
                  {JSON.stringify(r, null, 2)}
                </pre>
              </details>
            );
          })}
          <Pager
            count={data.events.length}
            page={filter.page}
            set={(v) => modify("page", v)}
          />
        </>
      )}
    </div>
  );
}
export default function BillingCenter() {
  const [q, search] = useState(""),
    [id, select] = useState(),
    [page, set] = useState(0),
    [rev, refresh] = useState(0);

  const { data, error } = useRecords(
    root + "?" + new URLSearchParams({ q, page, rev }),
  );
  return (
    <section className="space-y-4 rounded-2xl border border-zinc-700 bg-zinc-900 p-5 text-sm">
      <h2 className="text-xl font-bold">Billing & Dispute Center</h2>
      <button className={btn} onClick={() => refresh(rev + 1)}>
        Refresh records
      </button>
      {error && <p>{error}</p>}
      {data?.alerts.map((a) => (
        <button
          className="block text-left text-amber-300"
          key={a.dispute}
          onClick={() => select(a.account)}
        >
          {a.dispute} • Due {et(a.deadline)} {a.account ? "" : "• unmatched"}
        </button>
      ))}
      <details>
        <summary className="cursor-pointer">
          Billing totals, review flags and customer search
        </summary>
        <div className="my-4 grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">
          {Object.entries(data?.summary || {}).map(([key, v]) => (
            <div key={key} className="rounded-lg bg-zinc-800 p-3 capitalize">
              {key.replaceAll("_", " ")}
              <strong className="block text-xl">{v ?? "—"}</strong>
            </div>
          ))}
        </div>
        <p>
          Recorded history only. Gross MRR excludes taxes and discounts. Dispute
          totals cover USD.
        </p>
        {data?.flags.map((f) => (
          <div key={f.id}>
            <button className={btn} onClick={() => select(f.account)}>
              #{f.account} • {f.reason}
            </button>
            <button
              className={btn}
              onClick={async () => {
                if (window.confirm("Mark reviewed?")) {
                  await apiRequest(
                    root + "/review/" + f.id,
                    post({ decision: "Reviewed" }),
                  );
                  refresh(rev + 1);
                }
              }}
            >
              Mark reviewed
            </button>
          </div>
        ))}
        <input
          className={input + " my-4 w-full"}
          value={q}
          onChange={(e) => {
            search(e.target.value);
            set(0);
          }}
          placeholder="Search name, agency, email, account or Stripe reference"
        />
        <div className="max-h-56 overflow-auto">
          {data?.accounts.map((u) => (
            <button
              key={u.id}
              className="block w-full border-t border-zinc-700 py-2 text-left"
              onClick={() => select(u.id)}
            >
              #{u.id} • {u.name} • {u.business_name} • {u.email}
            </button>
          ))}
        </div>
        <Pager count={data?.accounts.length || 0} page={page} set={set} />
      </details>
      {id && <Customer key={id + "-" + rev} id={id} />}
    </section>
  );
}
