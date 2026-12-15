/** Base class of every error servkit throws on purpose. */
export class ServkitError extends Error {
  /** servkit's id for the run, when the error happened inside one. */
  runId: string | null = null;
  /** The run's id in the OpenServ console, when SERV returned one. */
  servRunId: string | null = null;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

// Defining and running graphs
export class GraphInvalid extends ServkitError {}
export class InputInvalid extends ServkitError {}
export class GuardBlocked extends ServkitError {}
export class GraphNotFound extends ServkitError {}
export class BalanceTooLow extends ServkitError {}
export class GraphNeedsRegenerating extends ServkitError {}
export class GraphRunFailed extends ServkitError {}
export class ToolCallUnsupported extends ServkitError {}
export class OutputTruncated extends ServkitError {}
export class FixtureMissing extends ServkitError {}

export class OutputInvalid extends ServkitError {
  constructor(
    message: string,
    /** What the model returned, unchanged. */
    readonly rawText: string,
  ) {
    super(message);
  }
}

// Talking to SERV
export class AuthFailed extends ServkitError {}
export class TimedOut extends ServkitError {}
export class NetworkFailed extends ServkitError {}

export class ApiError extends ServkitError {
  constructor(
    message: string,
    /** The HTTP status code. */
    readonly status: number,
  ) {
    super(message);
  }
}

// Paying
export class PaymentRefused extends ServkitError {}

/** The payment may or may not have gone through. Check the receipt before paying again. */
export class PaymentOutcomeUnknown extends ServkitError {
  constructor(
    message: string,
    readonly receiptPath: string,
    /** What the seller answered, if it answered at all. */
    readonly response: Response | null = null,
  ) {
    super(message);
  }
}

/** The payment went through, but something after it failed. Paying again would cost money twice. */
export class PaidWithError extends ServkitError {
  constructor(
    message: string,
    readonly txHash: string,
    readonly receiptPath: string,
    /** What you paid for, or as much of it as arrived. */
    readonly response: Response,
  ) {
    super(message);
  }
}
