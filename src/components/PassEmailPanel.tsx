import { useEffect, useRef, useState } from "react";
import { CircleAlert, Info, Mail, RefreshCw } from "lucide-react";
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
  const [testSender, setTestSender] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [message, setMessage] = useState("");
  const [attention, setAttention] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const stop = useRef(false);

  async function load() {
    setLoading(true);
    setProgress(null);
    setMessage("");
    setAttention(false);
    try {
      const [rows, settings] = await Promise.all([
        gateway.getPassEmailRecipients(),
        gateway.getPassEmailSettings(),
      ]);
      if (!mounted.current) return;
      setRecipients(rows);
      setConfigured(settings.configured);
      setTestSender(settings.testSender === true);
    } catch (error) {
      if (mounted.current) {
        setConfigured(false);
        setAttention(true);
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
    setAttention(false);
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
          setAttention(Boolean(outcome));
          if (outcome && body.current) body.current.scrollTop = 0;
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
      <div
        className="pass-email-body"
        ref={body}
        tabIndex={0}
        aria-label="Email recipient details"
      >
        {message ? (
          <div
            className="pass-email-notice"
            data-attention={attention}
            role="status"
          >
            {attention ? (
              <CircleAlert size={18} aria-hidden="true" />
            ) : (
              <Info size={18} aria-hidden="true" />
            )}
            <p>{message}</p>
          </div>
        ) : (
          !loading &&
          (testSender || !configured ? (
            <div className="pass-email-notice">
              <Info size={18} aria-hidden="true" />
              <p>
                {testSender && configured
                  ? "Resend test mode sends only to the inbox registered with Resend."
                  : gateway.kind === "demo"
                    ? "Rehearsal shows recipients without sending emails."
                    : "Email sending is waiting for a verified sender configuration."}
              </p>
            </div>
          ) : null)
        )}
        {loading ? (
          <p className="pass-email-empty" role="status">
            Loading recipients…
          </p>
        ) : (
          <>
            <ul className="pass-email-totals" aria-label="Email summary">
              <li>
                <strong>{pending.length}</strong>
                <span>To send</span>
              </li>
              <li>
                <strong>{sent}</strong>
                <span>Sent</span>
              </li>
              <li>
                <strong>{missing}</strong>
                <span>Missing email</span>
              </li>
              {review > 0 && (
                <li>
                  <strong>{review}</strong>
                  <span>Need review</span>
                </li>
              )}
            </ul>
            {recipients.length ? (
              <ul
                className="pass-email-recipients"
                aria-label="Team email recipients"
              >
                {recipients.map((row) => (
                  <li key={row.id}>
                    <div className="pass-email-identity">
                      <div>
                        <span>{row.code}</span>
                        <strong>{row.name}</strong>
                      </div>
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
              <div className="pass-email-empty">
                <Mail size={25} aria-hidden="true" />
                <strong>No recipients yet</strong>
                <p>Import your roster in Team Management to add recipients.</p>
              </div>
            )}
          </>
        )}
      </div>
      <div className="pass-email-footer">
        {progress && (
          <div className="pass-email-progress">
            {sending && (
              <progress
                max={progress.total}
                value={progress.done}
                aria-label="Email send progress"
              />
            )}
            <p role="status">
              {progress.done} of {progress.total} recipients processed
            </p>
          </div>
        )}
        <div className="button-row pass-email-actions">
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
          <p className="pass-email-footnote">
            Keep this panel open while emails send.
          </p>
        )}
      </div>
    </div>
  );
}
