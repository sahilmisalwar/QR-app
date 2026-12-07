import { useEffect, useRef, useState } from "react";
import { Mail, RefreshCw } from "lucide-react";
import type {
  Gateway,
  PassEmailRecipient,
  PassEmailStatus,
} from "../lib/types";

const labels: Record<PassEmailStatus, string> = {
  missing: "Missing email",
  ready: "Ready",
  sending: "Sending",
  sent: "Sent",
  failed: "Failed",
  unknown: "Retry available",
  review: "Check email service",
  changed: "Recipient or pass changed",
};

function canSend({ status }: PassEmailRecipient) {
  return ["ready", "failed", "unknown"].includes(status);
}

export function PassEmailPanel({ gateway }: { gateway: Gateway }) {
  const [recipients, setRecipients] = useState<PassEmailRecipient[]>([]);
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [message, setMessage] = useState("");
  const mounted = useRef(false);
  const stop = useRef(false);

  async function load() {
    setLoading(true);
    setMessage("");
    try {
      const [rows, settings] = await Promise.all([
        gateway.getPassEmailRecipients(),
        gateway.getPassEmailSettings(),
      ]);
      if (!mounted.current) return;
      setRecipients(rows);
      setConfigured(settings.configured);
    } catch (error) {
      if (mounted.current) {
        setConfigured(false);
        setMessage(
          error instanceof Error
            ? error.message
            : "Could not load email recipients.",
        );
      }
    } finally {
      if (mounted.current) setLoading(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [gateway]);

  async function send(batch: PassEmailRecipient[]) {
    stop.current = false;
    setMessage("");
    setProgress({ done: 0, total: batch.length });
    setSending(true);
    let completed = 0;
    let outcome = "";
    try {
      for (const recipient of batch) {
        if (stop.current || !mounted.current) break;
        const result = await gateway.sendPassEmail(recipient);
        completed++;
        if (!mounted.current) return;
        setProgress({ done: completed, total: batch.length });
        setRecipients((rows) =>
          rows.map((row) =>
            row.id === recipient.id
              ? { ...row, status: result.status, detail: null }
              : row,
          ),
        );
        if (result.stopMessage) {
          outcome = result.stopMessage;
          break;
        }
        if (completed < batch.length)
          await new Promise((resolve) => window.setTimeout(resolve, 350));
      }
    } catch (error) {
      outcome =
        error instanceof Error
          ? error.message
          : "Sending paused. Review the recipients before retrying.";
    } finally {
      if (mounted.current) {
        try {
          setRecipients(await gateway.getPassEmailRecipients());
        } catch {
          outcome ||=
            "Could not refresh the results. Use Refresh before continuing.";
          setConfigured(false);
        }
        if (mounted.current) {
          setSending(false);
          setMessage(
            outcome ||
              (stop.current
                ? "Sending stopped. You can resume from this list."
                : "Finished processing the selected recipients."),
          );
        }
      }
    }
  }

  const pending = recipients.filter(canSend);
  const sent = recipients.filter((row) => row.status === "sent").length;
  const missing = recipients.filter((row) => row.status === "missing").length;
  const review = recipients.filter((row) => row.status === "review").length;

  return (
    <div className="pass-email-panel">
      <p>
        Review the team leaders and send each one their team’s current QR pass.
      </p>
      {!loading && !configured && !message && (
        <p className="form-note">
          {gateway.kind === "demo"
            ? "Rehearsal shows the recipient list. Live email requires a verified sender."
            : "Email sending is waiting for a verified sender configuration."}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {loading ? (
        <p role="status">Loading recipients…</p>
      ) : (
        <>
          <p className="pass-email-totals">
            <strong>{pending.length} ready</strong>
            <span>{sent} sent</span>
            <span>{missing} missing email</span>
            {review > 0 && <span>{review} need review</span>}
          </p>
          {recipients.length ? (
            <ul
              className="pass-email-recipients"
              aria-label="Team email recipients"
            >
              {recipients.map((row) => (
                <li key={row.id}>
                  <div>
                    <strong>
                      {row.code} · {row.name}
                    </strong>
                    {row.email && <span>{row.email}</span>}
                    {row.detail && row.status !== "sent" && (
                      <small>{row.detail}</small>
                    )}
                  </div>
                  <span className="pass-email-state" data-status={row.status}>
                    {labels[row.status]}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p>Import your roster in Team Management to add recipients.</p>
          )}
        </>
      )}
      {progress && (
        <p role="status">
          {progress.done} of {progress.total} recipients processed
        </p>
      )}
      <div className="button-row">
        {sending ? (
          <button
            type="button"
            className="button"
            onClick={() => {
              stop.current = true;
            }}
          >
            Stop after this email
          </button>
        ) : (
          <button
            type="button"
            className="button primary"
            disabled={!configured || loading || !pending.length}
            onClick={() => void send(pending)}
          >
            <Mail size={17} /> Send {pending.length || ""} QR{" "}
            {pending.length === 1 ? "email" : "emails"}
          </button>
        )}
        <button
          type="button"
          className="button"
          disabled={loading || sending}
          onClick={() => void load()}
        >
          <RefreshCw size={16} /> Refresh
        </button>
      </div>
      {sending && (
        <p className="form-note">Keep this panel open while emails send.</p>
      )}
      {!sending && sent > 0 && (
        <p className="form-note">
          Sent means the email service accepted the message.
        </p>
      )}
    </div>
  );
}
