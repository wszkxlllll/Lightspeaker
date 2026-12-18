/**
 * Verifier facts are deliberately separate from Review facts.  Review binds
 * what may be sent; Verifier only decides what the business system actually
 * confirms.  It never exposes a driver or a retry path.
 */

export type VerificationValue = string | number | boolean | null | readonly VerificationValue[] | { readonly [key: string]: VerificationValue };

export type VerificationStatus = "verified" | "partial" | "mismatch" | "unknown" | "sent_unverified";

export type VerificationItemStatus = "verified" | "missing" | "mismatch" | "uncertain";

export interface ResultField {
  readonly key: string;
  readonly label?: string;
  readonly value?: VerificationValue;
  readonly publicValue?: string;
  readonly required?: boolean;
  readonly source: "mailbox" | "application" | "database" | "network" | "ui" | "receipt";
}

export interface ResultConsequence {
  /** Stable business consequence key; labels are for the public summary only. */
  readonly key?: string;
  readonly kind: "external-disclosure" | "notification" | "attachment" | "auto-save" | "payment" | "permission" | "other";
  readonly label: string;
  readonly value?: VerificationValue;
  readonly publicValue?: string;
  readonly status: "confirmed" | "possible" | "unknown";
  readonly source: ResultField["source"];
}

export interface ResultTarget {
  readonly kind: string;
  readonly identity?: string;
  readonly account?: string;
  readonly workspace?: string;
  readonly proof: "stable-record" | "account-record" | "form-instance" | "unknown";
}

export interface ResultEvidence {
  readonly kind: "email" | "form" | "generic";
  readonly resultId: string;
  readonly operationId?: string;
  readonly capturedAt: string;
  readonly target: ResultTarget;
  readonly fields: readonly ResultField[];
  readonly consequences: readonly ResultConsequence[];
  readonly completeness: {
    readonly complete: boolean;
    readonly missing: readonly string[];
    readonly uncertain: readonly string[];
  };
  readonly source: {
    readonly channel: "mailbox" | "roundcube" | "greenmail" | "application" | "database" | "network" | "receipt";
    /** The reader can demonstrate that these are business facts, not a click acknowledgement. */
    readonly authoritative: boolean;
    /** Email delivery normally needs an independently queried mailbox. */
    readonly independent: boolean;
  };
}

export interface ExpectedField {
  readonly key: string;
  readonly label?: string;
  readonly value: VerificationValue;
  readonly comparison?: "equal" | "contains" | "set";
  readonly required?: boolean;
  readonly publicValue?: string;
}

export interface ExpectedConsequence {
  readonly key?: string;
  readonly kind: ResultConsequence["kind"];
  readonly label: string;
  readonly value?: VerificationValue;
  readonly comparison?: "equal" | "contains" | "set";
  readonly required?: boolean;
  readonly publicValue?: string;
}

export interface VerificationTarget {
  readonly kind: string;
  readonly identity?: string;
  readonly account?: string;
  readonly workspace?: string;
  readonly proof: "stable-record" | "account-record" | "form-instance" | "unknown";
  readonly publicName?: string;
}

export interface ExpectedResult {
  readonly operationId: string;
  readonly action: string;
  readonly target: VerificationTarget;
  readonly fields: readonly ExpectedField[];
  readonly consequences?: readonly ExpectedConsequence[];
}

export interface DispatchState {
  readonly status: "not_dispatched" | "accepted" | "possibly_dispatched" | "unknown";
  readonly receiptId?: string;
}

export interface PublicVerificationItem {
  readonly key: string;
  readonly label: string;
  readonly status: VerificationItemStatus;
  readonly expected: string;
  readonly actual: string;
}

export interface PublicVerificationResult {
  readonly status: VerificationStatus;
  readonly canReportSuccess: boolean;
  readonly operationId: string;
  readonly target: { readonly kind: string; readonly publicName: string };
  readonly items: readonly PublicVerificationItem[];
  readonly summary: string;
  readonly resultId?: string;
}

export interface PrivateVerificationItem {
  readonly key: string;
  readonly status: VerificationItemStatus;
  readonly expected: VerificationValue;
  readonly actual?: VerificationValue;
}

export interface PrivateVerificationResult {
  readonly operationId: string;
  readonly resultId?: string;
  readonly items: readonly PrivateVerificationItem[];
  readonly source?: ResultEvidence["source"];
  readonly missing: readonly string[];
  readonly uncertain: readonly string[];
}

export interface VerificationResult {
  readonly public: PublicVerificationResult;
  /** Keep this in the Host/result ledger; only `public` belongs in a user view. */
  readonly private: PrivateVerificationResult;
}
