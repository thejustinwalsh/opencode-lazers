import type { TaskRepository } from "../../storage.ts"
import { taskTitle } from "../../tasks/presentation.ts"
import { publishReviewedCommit, type HostCommand } from "./host.ts"
import type { PublicationHost } from "./service.ts"

export function githubPublicationHost(
  repository: TaskRepository,
  command?: HostCommand,
): PublicationHost {
  return {
    async publish(input, signal) {
      const task = repository.get(input.taskID)
      if (!task) throw new Error("Restore the landing task before retrying publication")
      const reference = repository.referenceFor(input.taskID) ?? input.taskID
      const title = taskTitle(task.proposal.sessionName || task.proposal.objective)
      const { pullRequest, remoteHead } = await publishReviewedCommit(
        {
          directory: input.directory,
          remote: input.remote,
          repository: input.repository,
          branch: input.headBranch,
          baseBranch: input.baseBranch,
          reviewedCommit: input.reviewedCommit,
          expectedRemoteHead: input.expectedRemoteHead,
          boundPullRequest: input.boundPullRequest,
          title: `${reference} · ${title}`,
          body: `Task ${reference}\n\nReviewed commit: ${input.reviewedCommit}`,
        },
        command,
        signal,
        input.assertNotCancelled,
      )
      return {
        remoteHead,
        pullRequestID: pullRequest.id,
        pullRequestNumber: pullRequest.number,
        pullRequestURL: pullRequest.url,
        pullRequestTitle: pullRequest.title,
      }
    },
  }
}
