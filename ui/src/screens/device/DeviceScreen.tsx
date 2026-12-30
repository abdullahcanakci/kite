import { useEffect, useState } from "react";
import { useDeletePushSubscription, usePushStatus, useSubscribePush, useTestPush, useUpdatePushSubscription } from "../../api/hooks";
import type { PushEventKind, PushStatus, PushSubscriptionView } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Checkbox } from "../../components/Field";
import { Skeleton } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { longDate } from "../../lib/format";
import {
  deviceLabel,
  getInstallPrompt,
  isStandalone,
  keyBytes,
  onInstallPromptChange,
  platform,
  sameKey,
  subscriptionJson,
} from "../../lib/pwa";
import { useOwner } from "../../shell/AuthGate";
import { PageHeader } from "../../shell/PageHeader";
import { type BrowserPush, useBrowserPush } from "./useBrowserPush";

const EVENTS: { key: PushEventKind; label: string }[] = [
  { key: "inbound", label: "New mail" },
  { key: "drafts", label: "Agent drafts waiting for approval" },
  { key: "delivery", label: "Bounced or failed messages" },
];

/**
 * This device: installing Kite as an app, and push notifications for this browser, plus every
 * device that gets them. Reached from the avatar (rail on desktop, the Inbox header on a phone).
 */
export function DeviceScreen() {
  const owner = useOwner();
  const status = usePushStatus();
  const browser = useBrowserPush();

  return (
    <div className="page device-page">
      <PageHeader
        title="This device"
        subtitle={owner.email ? `Signed in as ${owner.email}` : undefined}
        back={{ to: "/inbox", label: "Back to Inbox" }}
      />
      <InstallSection />
      {status.isPending && <Skeleton lines={4} label="Loading notification settings" />}
      {status.isError && (
        <Banner actions={<Button onClick={() => void status.refetch()}>Try again</Button>}>{errorText(status.error)}</Banner>
      )}
      {status.data && (
        <>
          <NotificationsSection status={status.data} browser={browser} />
          <DevicesSection status={status.data} browser={browser} />
        </>
      )}
    </div>
  );
}

function InstallSection() {
  const [prompt, setPrompt] = useState(getInstallPrompt);
  useEffect(() => onInstallPromptChange(() => setPrompt(getInstallPrompt())), []);
  const standalone = isStandalone();
  const ios = platform() === "ios";

  let body;
  if (standalone) body = <p>Kite is installed on this device and running as an app.</p>;
  else if (ios) {
    body = (
      <p>
        On iPhone and iPad, notifications work only in the installed app. In Safari, tap <strong>Share</strong>, then{" "}
        <strong>Add to Home Screen</strong>, open Kite from the Home Screen, and turn notifications on there. Needs iOS 16.4 or later.
      </p>
    );
  } else if (prompt) {
    body = <p>Install Kite as an app: it opens in its own window and shows up with your other apps.</p>;
  } else {
    body = (
      <p>
        To install Kite as an app, use your browser's menu: <strong>Install app</strong> or <strong>Add to Home screen</strong>. On a
        computer or Android, notifications also work in a normal browser tab.
      </p>
    );
  }

  return (
    <section className="section" aria-labelledby="install-heading">
      <div className="section-head">
        <h2 id="install-heading" className="section-title">
          App
        </h2>
        {!standalone && prompt && (
          <Button
            onClick={() => {
              void prompt.prompt().catch(() => undefined);
            }}
          >
            Install Kite
          </Button>
        )}
      </div>
      <div className="card">{body}</div>
    </section>
  );
}

function deniedHelp(): string {
  if (platform() === "ios") return "To allow them again, open the Settings app › Notifications › Kite, and turn Allow Notifications on.";
  return "To allow them again, open this site's settings (the icon to the left of the address, or the app's menu › App info), set Notifications to Allow, then come back here.";
}

function NotificationsSection({ status, browser }: { status: PushStatus; browser: BrowserPush }) {
  const notify = useToast();
  const subscribe = useSubscribePush();
  const update = useUpdatePushSubscription();
  const remove = useDeletePushSubscription();
  const test = useTestPush();
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const endpoint = browser.subscription?.endpoint;
  const current = status.subscriptions.find((sub) => sub.endpoint === endpoint) ?? null;

  /** Called straight from the tap: Safari only shows the permission prompt from a user gesture. */
  async function turnOn() {
    setError(null);
    const reg = browser.registration;
    if (!reg || !status.public_key) return;
    setWorking(true);
    try {
      const subscription = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(status.public_key) });
      await subscribe.mutateAsync({ subscription: subscriptionJson(subscription), label: deviceLabel() });
      notify("Notifications are on for this device");
    } catch (caught) {
      if (typeof Notification !== "undefined" && Notification.permission === "denied") setError(null);
      else setError(errorText(caught));
    } finally {
      setWorking(false);
      await browser.refresh();
    }
  }

  /** The browser has a subscription Kite does not know (removed elsewhere, or made with an old key). */
  async function reconnect() {
    setError(null);
    const reg = browser.registration;
    let subscription = browser.subscription;
    if (!reg || !subscription || !status.public_key) return;
    setWorking(true);
    try {
      if (!sameKey(subscription, status.public_key)) {
        await subscription.unsubscribe();
        subscription = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(status.public_key) });
      }
      await subscribe.mutateAsync({ subscription: subscriptionJson(subscription), label: deviceLabel() });
      notify("Notifications are on for this device");
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setWorking(false);
      await browser.refresh();
    }
  }

  async function turnOff() {
    setError(null);
    setWorking(true);
    try {
      await browser.subscription?.unsubscribe();
      if (current) await remove.mutateAsync(current.id);
      notify("Notifications are off for this device");
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setWorking(false);
      await browser.refresh();
    }
  }

  async function sendTest() {
    if (!current) return;
    try {
      const result = await test.mutateAsync(current.id);
      if (result.delivered) notify("Test sent. It should arrive in a few seconds.");
      else if (result.removed) {
        notify("The push service says this subscription has expired, so Kite removed it. Turn notifications on again.", "error");
        await browser.refresh();
      } else notify(`The push service did not take the test: ${result.error ?? "unknown error"}`, "error");
    } catch (caught) {
      notify(errorText(caught), "error");
    }
  }

  function setPref(body: { events?: Partial<Record<PushEventKind, boolean>>; hide_details?: boolean }) {
    if (!current) return;
    update.mutate({ id: current.id, body }, { onError: (caught) => notify(errorText(caught), "error") });
  }

  let content;
  if (!status.available) {
    content = (
      <Banner tone="info" title="Push notifications are not set up on this Kite">
        <p>
          The Worker needs a push key. Whoever deploys Kite runs <span className="mono">npm run deploy:vapid</span> (or{" "}
          <span className="mono">npm run deploy</span>, which does it too); see the README, “The installed app and push notifications”.
        </p>
        {status.missing.length > 0 && <p className="muted small">Missing: {status.missing.join(", ")}</p>}
      </Banner>
    );
  } else if (!browser.supported) {
    content = (
      <Banner tone="info" title="This browser cannot receive push notifications">
        {platform() === "ios" && !isStandalone()
          ? "On iPhone and iPad, add Kite to the Home Screen first (see App above) and open it from there."
          : "Try a current version of Chrome, Edge, Firefox or Safari."}
      </Banner>
    );
  } else if (!browser.ready) {
    content = <Skeleton lines={2} label="Checking this browser" />;
  } else if (browser.permission === "denied") {
    content = (
      <Banner tone="warning" title="Notifications are blocked for Kite in this browser">
        {deniedHelp()}
      </Banner>
    );
  } else if (!browser.registration) {
    content = (
      <Banner tone="warning" title="Kite's service worker is not running">
        Notifications need it. Reload the page; if this keeps happening, sign in again through Cloudflare Access.
      </Banner>
    );
  } else if (browser.subscription && !current) {
    content = (
      <div className="card">
        <p>This browser is subscribed, but Kite does not have it in its device list (it was removed, or the server key changed).</p>
        <div>
          <Button variant="filled" onClick={() => void reconnect()} busy={working}>
            Reconnect notifications
          </Button>
        </div>
      </div>
    );
  } else if (!current) {
    content = (
      <div className="card">
        <p>Get a notification on this device for new mail, agent drafts waiting for you, and messages that bounce.</p>
        <div>
          <Button variant="filled" onClick={() => void turnOn()} busy={working}>
            Turn on notifications
          </Button>
        </div>
      </div>
    );
  } else {
    content = (
      <div className="card device-settings">
        <fieldset className="fieldset">
          <legend className="field-label">Notify me about</legend>
          {EVENTS.map((event) => (
            <Checkbox
              key={event.key}
              label={event.label}
              checked={current.events[event.key]}
              onChange={(change) => setPref({ events: { [event.key]: change.target.checked } })}
            />
          ))}
        </fieldset>
        <Checkbox
          label="Hide details on the lock screen"
          checked={current.hide_details}
          onChange={(change) => setPref({ hide_details: change.target.checked })}
        />
        <p className="muted small">
          {current.hide_details
            ? "Notifications say only what happened and in which project, e.g. “New mail in Northwind”."
            : "Notifications show the sender and subject. Turn this on to show only what happened and in which project."}
        </p>
        <div className="row-actions">
          <Button onClick={() => void sendTest()} busy={test.isPending}>
            Send a test notification
          </Button>
          <Button variant="danger-text" onClick={() => void turnOff()} busy={working}>
            Turn off on this device
          </Button>
        </div>
      </div>
    );
  }

  return (
    <section className="section" aria-labelledby="notifications-heading">
      <div className="section-head">
        <h2 id="notifications-heading" className="section-title">
          Notifications on this device
        </h2>
      </div>
      {content}
      {error && <Banner>{error}</Banner>}
      {status.available && (
        <p className="muted small">Projects you mute on the Projects screen send no notifications to any device.</p>
      )}
      {status.available && (
        <p className="muted small">
          Notifications reach a device even after its Cloudflare Access session ends. To stop them, remove the device below.
        </p>
      )}
    </section>
  );
}

function DevicesSection({ status, browser }: { status: PushStatus; browser: BrowserPush }) {
  const notify = useToast();
  const remove = useDeletePushSubscription();
  const [confirming, setConfirming] = useState<PushSubscriptionView | null>(null);
  const endpoint = browser.subscription?.endpoint;
  if (!status.subscriptions.length) return null;

  async function confirmRemove(sub: PushSubscriptionView) {
    await remove.mutateAsync(sub.id);
    if (sub.endpoint === endpoint) {
      await browser.subscription?.unsubscribe().catch(() => false);
      await browser.refresh();
    }
    setConfirming(null);
    notify("Device removed");
  }

  return (
    <section className="section" aria-labelledby="devices-heading">
      <div className="section-head">
        <h2 id="devices-heading" className="section-title">
          Devices that get notifications
        </h2>
      </div>
      <ul className="device-list" aria-label="Devices">
        {status.subscriptions.map((sub) => (
          <li key={sub.id} className="card device-row">
            <div className="device-row-main">
              <span className="device-row-name">
                {sub.label || `${sub.service} push`}
                {sub.endpoint === endpoint && <Chip tone="solid">This device</Chip>}
              </span>
              <span className="muted small">
                Added {longDate(sub.created_at)} · {sub.last_success_at ? `Last delivered ${longDate(sub.last_success_at)}` : "Nothing delivered yet"}
                {sub.hide_details ? " · Details hidden" : ""}
              </span>
              {sub.last_error && (
                <span className="small danger-text">
                  Last attempt failed: {sub.last_error}
                  {sub.failure_count > 1 ? ` (${sub.failure_count} times in a row)` : ""}
                </span>
              )}
            </div>
            <Button variant="danger-text" onClick={() => setConfirming(sub)} aria-label={`Remove ${sub.label || "device"}`}>
              Remove
            </Button>
          </li>
        ))}
      </ul>
      {confirming && (
        <ConfirmDialog
          title="Remove this device?"
          confirmLabel="Remove device"
          danger
          busy={remove.isPending}
          error={remove.error ? errorText(remove.error) : null}
          onConfirm={() => confirmRemove(confirming)}
          onCancel={() => {
            remove.reset();
            setConfirming(null);
          }}
        >
          {confirming.label || "This device"} stops getting Kite's notifications. It can turn them on again from its own This device page.
        </ConfirmDialog>
      )}
    </section>
  );
}
