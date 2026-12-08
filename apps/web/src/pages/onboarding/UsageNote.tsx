import { useAnalyticsSwitch, useAuthConfig } from "@agenteschat/client";
import { useTranslation } from "react-i18next";

/**
 * Product analytics, said where the onboarding starts (no step of its own): on from the start, in one quiet line with
 * the way to turn it off, and on again; where the law asks first, a question, off until a yes. Nothing where the server sends no analytics. `as="note"`: in a box's footer.
 */
export function UsageNote({ as = "line" }: { as?: "line" | "note" }) {
  const { t } = useTranslation();
  const usage = useAnalyticsSwitch();
  const privacyUrl = useAuthConfig().data?.privacyUrl;
  if (!usage.shown) return null;
  const choice = (on: boolean, label: string) => (
    <button type="button" className="ac-link" disabled={usage.saving} onClick={() => usage.set(on)}>
      {label}
    </button>
  );
  const words = usage.ask ? (
    <span>
      {t("onboarding.flow.usage.ask")}{" "}
      {privacyUrl ? (
        // Beside the onboarding, which keeps its answers.
        <a className="ac-link" href={privacyUrl} target="_blank" rel="noreferrer">
          {t("auth.privacy")}
        </a>
      ) : null}
      {/* Both answers on one line of their own. */}
      <br />
      {choice(true, t("onboarding.flow.usage.allow"))} · {choice(false, t("onboarding.flow.usage.deny"))}
    </span>
  ) : (
    <span>
      {usage.on ? t("onboarding.flow.usage.on") : t("onboarding.flow.usage.off")} ·{" "}
      {choice(!usage.on, usage.on ? t("onboarding.flow.usage.turnOff") : t("onboarding.flow.usage.turnOn"))}
    </span>
  );
  return as === "note" ? (
    <span className="onbx__note onb-usage" aria-live="polite">
      {words}
    </span>
  ) : (
    <p className="onb-usage" aria-live="polite">
      {words}
    </p>
  );
}
