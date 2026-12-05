import type { Database } from "bun:sqlite"

/** OpenCode can run multiple tools from one assistant message. */
export type CompletionInvocation = {
  operationID: string
  inputID: string
  assistantID: string
  callID: string
}

export function completionCallReply(db: Database, key: CompletionInvocation) {
  const row = db
    .query<{ reply: string }, [string, string, string, string]>(
      "SELECT reply FROM runner_completion_replies WHERE operation_id=? AND input_id=? AND assistant_id=? AND call_id=?",
    )
    .get(key.operationID, key.inputID, key.assistantID, key.callID)
  return row
    ? (JSON.parse(row.reply) as { status: string; next?: string; feedback?: string })
    : undefined
}

/** Call inside the transaction that commits the corresponding machine transition. */
export function recordCompletionReply<T extends { status: string }>(
  db: Database,
  key: CompletionInvocation,
  reply: T,
) {
  db.query(
    "INSERT INTO runner_completion_replies(operation_id,input_id,assistant_id,call_id,reply) VALUES(?,?,?,?,?)",
  ).run(key.operationID, key.inputID, key.assistantID, key.callID, JSON.stringify(reply))
  return reply
}
