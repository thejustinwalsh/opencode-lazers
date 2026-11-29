import type { JsonValue } from "@opencode/client"
import type { OpenCode } from "@opencode/sdk/effect"
import { Effect, Schema } from "effect"
import { Form } from "@opencode/schema/form"
import { Location } from "@opencode/schema/location"
import { Permission } from "@opencode/schema/permission"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import { AbsolutePath, RelativePath } from "@opencode/schema/schema"
import { Shell } from "@opencode/schema/shell"
import type {
  NativeInboxClient,
  NativeInboxDependencies,
  NativeInboxEndpoint,
} from "../../src/runner/native.ts"

const inProcessEndpoint: NativeInboxEndpoint = {
  url: "http://opencode.in-process",
  auth: undefined,
}

function mutableJson(value: Schema.Schema.Type<typeof Schema.Json>): JsonValue {
  if (Array.isArray(value)) return value.map((item) => mutableJson(item))
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mutableJson(item)]))
  return value
}

function mutableJsonRecord(value: unknown): Record<string, JsonValue> {
  const decoded = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(value)
  return Object.fromEntries(Object.entries(decoded).map(([key, item]) => [key, mutableJson(item)]))
}

function nonEmpty<A>(values: readonly A[]): [A, ...A[]] {
  const [first, ...rest] = values
  if (first === undefined) throw new Error("Expected a nonempty schema-validated array")
  return [first, ...rest]
}

function jsonWire(value: unknown) {
  const json = JSON.stringify(value)
  if (json === undefined) throw new Error("Schema encoding did not produce a JSON value")
  return JSON.parse(json) as unknown
}

function encodeSessionInfo(session: Session.Info) {
  const encoded = Schema.encodeSync(Session.Info)(session)
  return {
    ...encoded,
    metadata: encoded.metadata ? mutableJsonRecord(encoded.metadata) : undefined,
    permissions: encoded.permissions?.map((rule) => ({ ...rule })),
    revert: encoded.revert
      ? {
          ...encoded.revert,
          files: encoded.revert.files ? [...encoded.revert.files] : undefined,
        }
      : undefined,
  }
}

function encodeInboxEntry(entry: SessionInbox.Info) {
  const encoded = Schema.encodeSync(SessionInbox.Info)(entry)
  switch (encoded.type) {
    case "user":
      return {
        ...encoded,
        payload: {
          ...encoded.payload,
          files: encoded.payload.files ? [...encoded.payload.files] : undefined,
          agents: encoded.payload.agents ? [...encoded.payload.agents] : undefined,
          skills: encoded.payload.skills ? [...encoded.payload.skills] : undefined,
          metadata: encoded.payload.metadata
            ? mutableJsonRecord(encoded.payload.metadata)
            : undefined,
        },
      }
    case "synthetic":
      return {
        ...encoded,
        payload: {
          ...encoded.payload,
          metadata: encoded.payload.metadata
            ? mutableJsonRecord(encoded.payload.metadata)
            : undefined,
        },
      }
    default:
      return encoded
  }
}

type NativeWireMessage = Awaited<ReturnType<NativeInboxClient["message"]["list"]>>["data"][number]

function encodeSessionMessage(message: SessionMessage.Info): NativeWireMessage {
  return jsonWire(Schema.encodeSync(SessionMessage.Info)(message)) as NativeWireMessage
}

function encodeFormInfo(form: Form.Info) {
  const encoded = Schema.encodeSync(Form.Info)(form)
  return {
    ...encoded,
    metadata: encoded.metadata ? mutableJsonRecord(encoded.metadata) : undefined,
    fields: nonEmpty(encoded.fields.map(encodeFormField)),
  }
}

function encodeFormField(field: (typeof Form.Info.Type)["fields"][number]) {
  if (field.type === "external") return { ...field }
  if (field.type === "string")
    return {
      ...field,
      when: field.when ? [...field.when] : undefined,
      options: field.options ? [...field.options] : undefined,
    }
  if (field.type === "multiselect")
    return {
      ...field,
      when: field.when ? [...field.when] : undefined,
      options: [...field.options],
      default: field.default ? [...field.default] : undefined,
    }
  return { ...field, when: field.when ? [...field.when] : undefined }
}

function encodePermissionRequest(request: Permission.Request) {
  const encoded = Schema.encodeSync(Permission.Request)(request)
  return {
    ...encoded,
    resources: [...encoded.resources],
    save: encoded.save ? [...encoded.save] : undefined,
    metadata: encoded.metadata ? mutableJsonRecord(encoded.metadata) : undefined,
  }
}

function encodeShellInfo(shell: Shell.Info) {
  const encoded = Schema.encodeSync(Shell.Info)(shell)
  return {
    ...encoded,
    metadata: mutableJsonRecord(encoded.metadata),
  }
}

function encodeProjectInfo(project: Project.Info) {
  const encoded = Schema.encodeSync(Project.Info)(project)
  return {
    ...encoded,
    sandboxes: [...encoded.sandboxes],
  }
}

function nativeInboxClient(app: OpenCode.Interface): NativeInboxClient {
  return {
    server: {
      info: async () => {
        const info = await Effect.runPromise(app.server.info())
        return { ...info, urls: [...info.urls] }
      },
    },
    session: {
      active: () => Effect.runPromise(app.session.active()),
      get: async ({ sessionID }) =>
        encodeSessionInfo(
          await Effect.runPromise(app.session.get({ sessionID: Session.ID.make(sessionID) })),
        ),
      synthetic: async (input) => {
        const synthetic = await Effect.runPromise(
          app.session.synthetic({
            sessionID: Session.ID.make(input.sessionID),
            ...(typeof input.id === "string" ? { id: SessionMessage.ID.make(input.id) } : {}),
            text: input.text,
            ...(input.description ? { description: input.description } : {}),
            ...(input.metadata ? { metadata: input.metadata } : {}),
            ...(input.delivery ? { delivery: input.delivery } : {}),
            ...(input.resume !== null && input.resume !== undefined
              ? { resume: input.resume }
              : {}),
          }),
        )
        const encoded = Schema.encodeSync(SessionInbox.Synthetic)(synthetic)
        return {
          ...encoded,
          payload: {
            ...encoded.payload,
            metadata: encoded.payload.metadata
              ? mutableJsonRecord(encoded.payload.metadata)
              : undefined,
          },
        }
      },
      inbox: {
        list: async ({ sessionID }) =>
          (
            await Effect.runPromise(
              app.session.inbox.list({ sessionID: Session.ID.make(sessionID) }),
            )
          ).map((entry) => encodeInboxEntry(entry)),
        cancel: ({ sessionID, inboxID }) =>
          Effect.runPromise(
            app.session.inbox.cancel({
              sessionID: Session.ID.make(sessionID),
              inboxID: SessionMessage.ID.make(inboxID),
            }),
          ),
        update: ({ sessionID, inboxID, delivery }) =>
          Effect.runPromise(
            app.session.inbox.update({
              sessionID: Session.ID.make(sessionID),
              inboxID: SessionMessage.ID.make(inboxID),
              delivery,
            }),
          ),
      },
      update: (input) =>
        Effect.runPromise(
          app.session.update({
            ...input,
            sessionID: Session.ID.make(input.sessionID),
          }),
        ),
      message: {
        get: async ({ sessionID, messageID }) =>
          encodeSessionMessage(
            await Effect.runPromise(
              app.session.message.get({
                sessionID: Session.ID.make(sessionID),
                messageID: SessionMessage.ID.make(messageID),
              }),
            ),
          ),
      },
      list: async (input) => {
        const page = await Effect.runPromise(
          app.session.list({
            ...(input?.limit === undefined ? {} : { limit: input.limit }),
            ...(input?.order === undefined ? {} : { order: input.order }),
            ...(input?.search === undefined ? {} : { search: input.search }),
            ...(input?.parentID === undefined
              ? {}
              : {
                  parentID: input.parentID === null ? null : Session.ID.make(input.parentID),
                }),
            ...(input?.archived === undefined ? {} : { archived: input.archived }),
            ...(input?.directory === undefined
              ? {}
              : { directory: AbsolutePath.make(input.directory) }),
            ...(input?.project === undefined ? {} : { project: Project.ID.make(input.project) }),
            ...(input?.subpath === undefined ? {} : { subpath: RelativePath.make(input.subpath) }),
            ...(input?.cursor === undefined
              ? {}
              : { cursor: Schema.decodeUnknownSync(Session.ListCursor)(input.cursor) }),
          }),
        )
        return {
          data: page.data.map((session) => encodeSessionInfo(session)),
          cursor: page.cursor,
        }
      },
    },
    message: {
      list: async (input) => {
        const page = await Effect.runPromise(
          app.message.list({ ...input, sessionID: Session.ID.make(input.sessionID) }),
        )
        return {
          data: page.data.map((message) => encodeSessionMessage(message)),
          cursor: page.cursor,
        }
      },
    },
    form: {
      list: async (input) => {
        const response = await Effect.runPromise(app.form.list(input))
        return {
          location: Schema.encodeSync(Location.PublicRef)(response.location),
          data: response.data.map((form) => encodeFormInfo(form)),
        }
      },
    },
    permission: {
      request: {
        list: async (input) => {
          const response = await Effect.runPromise(app.permission.request.list(input))
          return {
            location: Schema.encodeSync(Location.PublicRef)(response.location),
            data: response.data.map((request) => encodePermissionRequest(request)),
          }
        },
      },
    },
    shell: {
      list: async (input) => {
        const response = await Effect.runPromise(app.shell.list(input))
        return {
          location: Schema.encodeSync(Location.PublicRef)(response.location),
          data: response.data.map((shell) => encodeShellInfo(shell)),
        }
      },
    },
    debug: {
      location: {
        list: async () =>
          (await Effect.runPromise(app.debug.location.list())).map((location) =>
            Schema.encodeSync(Location.PublicRef)(location),
          ),
        evict: (input) =>
          Effect.runPromise(
            app.debug.location.evict(
              input?.location?.directory
                ? {
                    location: {
                      directory: AbsolutePath.make(input.location.directory),
                    },
                  }
                : undefined,
            ),
          ),
      },
    },
    project: {
      list: async (input) =>
        (await Effect.runPromise(app.project.list(input))).map((project) =>
          encodeProjectInfo(project),
        ),
    },
  }
}

/** Bind the native outcome client to the public SDK app's own embedded transport. */
export function nativeInboxDependenciesForSDK(
  app: () => OpenCode.Interface,
): NativeInboxDependencies {
  return {
    discover: async () => inProcessEndpoint,
    make: (endpoint) => {
      if (endpoint !== inProcessEndpoint)
        throw new Error("Unexpected endpoint for the in-process native inbox binding")
      return nativeInboxClient(app())
    },
    processID: () => process.pid,
  }
}
