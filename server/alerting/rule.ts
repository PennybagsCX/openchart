// Purpose: Own the alert rule model, validation and per-account scoping (E7-01).
//
// Rules match one signal type (`funding_carry` | `level_alert`) on a numeric
// threshold, scoped to one account. CRUD lives in `ruleStore`; invalid rules
// are rejected with field-level errors. Rules are per account: account A can
// never read or write account B's rules.

export interface AlertRuleInput {
  /** Signal name to match, e.g. `funding_carry`. */
  readonly signal: string;
  /** Numeric threshold, in the signal's unit (bps for funding). */
  readonly threshold: number;
  /** Optional chain filter; null matches any chain. */
  readonly chain: string | null;
  /** Optional asset/subject filter; null matches any subject. */
  readonly asset: string | null;
  /** Delivery channel: `in_app` | `webhook` | `messaging`. */
  readonly channel: AlertChannel;
  /** Webhook URL for the webhook channel. */
  readonly webhookUrl?: string | null;
  /** Per-rule throttle limit in events per hour; 0 disables throttling. */
  readonly throttlePerHour: number;
  /** Quiet hours as [startHour, endHour) UTC, or null. */
  readonly quietHours?: readonly [number, number] | null;
  /** Whether the rule is enabled. */
  readonly enabled: boolean;
}

/** Delivery channel. */
export const ALERT_CHANNELS = ["in_app", "webhook", "messaging"] as const;
/** Delivery channel. */
export type AlertChannel = (typeof ALERT_CHANNELS)[number];

/** One stored alert rule. */
export interface AlertRule extends AlertRuleInput {
  readonly id: string;
  readonly accountId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** One field-level validation error. */
export interface FieldError {
  readonly field: string;
  readonly message: string;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<FieldError>;
}

const SIGNALS = ["funding_carry", "level_alert"];

/** Validates an alert rule input; returns field errors, never throws. */
export function validateRule(input: Partial<AlertRuleInput>): ValidationResult {
  const errors: FieldError[] = [];
  if (typeof input.signal !== "string" || !SIGNALS.includes(input.signal)) {
    errors.push({
      field: "signal",
      message: `signal must be one of ${SIGNALS.join(", ")}`,
    });
  }
  if (
    typeof input.threshold !== "number" ||
    !Number.isFinite(input.threshold)
  ) {
    errors.push({
      field: "threshold",
      message: "threshold must be a finite number",
    });
  }
  if (input.channel === undefined || !ALERT_CHANNELS.includes(input.channel)) {
    errors.push({
      field: "channel",
      message: `channel must be one of ${ALERT_CHANNELS.join(", ")}`,
    });
  }
  if (
    input.channel === "webhook" &&
    (typeof input.webhookUrl !== "string" ||
      !/^https?:\/\//.test(input.webhookUrl))
  ) {
    errors.push({
      field: "webhookUrl",
      message: "webhookUrl must be an http(s) URL",
    });
  }
  if (
    typeof input.throttlePerHour !== "number" ||
    !Number.isFinite(input.throttlePerHour) ||
    input.throttlePerHour < 0
  ) {
    errors.push({
      field: "throttlePerHour",
      message: "throttlePerHour must be >= 0",
    });
  }
  if (input.quietHours !== null && input.quietHours !== undefined) {
    const q = input.quietHours;
    const bad =
      !Array.isArray(q) ||
      q.length !== 2 ||
      q.some((h) => !Number.isInteger(h) || h < 0 || h > 24);
    if (bad)
      errors.push({
        field: "quietHours",
        message: "quietHours must be [startHour, endHour) in UTC",
      });
  }
  if (typeof input.enabled !== "boolean") {
    errors.push({ field: "enabled", message: "enabled must be a boolean" });
  }
  return { ok: errors.length === 0, errors };
}
