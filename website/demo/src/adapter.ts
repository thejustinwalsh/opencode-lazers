/** One recorded read and the contract schema that must accept it. */
export interface Read {
  label: string
  schema: { "~standard": { validate(value: unknown): unknown } }
  value: unknown
}
