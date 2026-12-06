export type Platform = "react-native" | "react-web" | "backend"
export const platforms: readonly Platform[] = ["react-native", "react-web", "backend"]
export type Signal = Platform | "react"

export function platformOf(specifier: string): Signal | undefined {
  if (/^(react-native|expo|expo-router)(\/|$)/.test(specifier)) return "react-native"
  if (/^(react-dom|next|react-native-web|@remix-run\/react)(\/|$)/.test(specifier))
    return "react-web"
  if (/^(express|fastify|hono|koa|@nestjs\/core|@nestjs\/common|node:https?)(\/|$)/.test(specifier))
    return "backend"
  if (/^react(\/|$)/.test(specifier)) return "react"
}

export type SkillMetadata = { id: string; name: string; description?: string; autoinvoke?: boolean }
const aliases: Record<Platform, RegExp> = {
  "react-native": /\b(react native(?! web)|expo)\b/,
  "react-web": /\b(react web|web react|react dom|next ?js|react native web)\b/,
  backend: /\b(backend|back end|server side|express(?:js)?|fastify|nestjs|hono|koa)\b/,
}
const generic =
  /^(?:(?:building|developing) )?(?:react native|react web|web react|backend|back end)(?: (?:development|guide|guidelines|best practices))?$/
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
export function platformSkills(skills: readonly SkillMetadata[], authored: readonly string[]) {
  const manual = new Set(authored.map((s) => words(s.split(/ — |\n/)[0]!)))
  return skills
    .flatMap((skill) => {
      if (
        skill.autoinvoke === false ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(skill.id) ||
        [skill.id, skill.name].some((s) => manual.has(words(s)))
      )
        return []
      const label = words(skill.id + " " + skill.name)
      const fromLabel = platforms.filter((platform) => aliases[platform].test(label))
      const applies = fromLabel.length
        ? fromLabel
        : platforms.filter((platform) => aliases[platform].test(words(skill.description ?? "")))
      return applies.length
        ? [
            {
              id: skill.id,
              description: (skill.description ?? skill.name).slice(0, 360),
              applies,
              generic: generic.test(words(skill.id)) || generic.test(words(skill.name)),
            },
          ]
        : []
    })
    .sort((a, b) => a.id.localeCompare(b.id))
}
