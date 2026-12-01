/** The runtime cannot safely attribute a candidate without a trustworthy reviewed baseline. */
export class VerificationReviewBasisError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "VerificationReviewBasisError"
  }
}
