import { defaultSettings, settingsSchema } from '../../contracts/student-contracts.js'
import type { StudentPrisma } from '../../db/client.js'
import type { Prisma } from '../../generated/prisma/client.js'

export type TonePreset = 'pragmatic' | 'default' | 'warm'

export function tonePreset(tone?: number): TonePreset {
  if (typeof tone !== 'number' || !Number.isFinite(tone)) return 'default'
  if (tone <= 33) return 'pragmatic'
  if (tone >= 67) return 'warm'
  return 'default'
}

export async function readStudentTone(
  db: StudentPrisma | Prisma.TransactionClient,
  studentId: string,
): Promise<TonePreset> {
  const row = await db.studentSettings.findUnique({
    where: { studentId },
    select: { payload: true },
  })
  if (!row) return tonePreset(defaultSettings.tone)
  const parsed = settingsSchema.safeParse(row.payload)
  return tonePreset(parsed.success ? parsed.data.tone : defaultSettings.tone)
}
